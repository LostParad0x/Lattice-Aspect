import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { Check, CornerDownRight, RotateCcw } from 'lucide-react';
import { SOURCE_LIMITS } from '@shared/collab/source';
import type { z } from 'zod/v3';
import type { sourceThreadViewSchema } from '@shared/collab/source';
import { LineDiff } from '../../components/ui';
import { ActorLabel, When, type People } from './parts';
import { suggestionOf, suggestionText } from './diff';
import { textProblem } from './flows';

/**
 * Line comment threads and their composer (package P2). A comment's text is the route's plain text, shown as text; a
 * fenced "suggestion" block in it is shown as the line it would replace beside the suggested line (the app's LineDiff),
 * and applied by its author revising the proposal (the routes keep no apply step).
 */

export type ThreadView = z.infer<typeof sourceThreadViewSchema>;

/** A comment's body: the words, and a suggested edit drawn as a small diff against the line it is on. */
export function CommentBody({ body, line }: { body: string; line?: string }) {
  const s = suggestionOf(body);
  if (!s) return <p className="src-cbody">{body}</p>;
  return <div className="src-cbody">
    {s.before ? <p>{s.before}</p> : null}
    <div className="src-suggest" role="group" aria-label="Suggested edit">
      <div className="src-suggest-head">Suggested edit{line === undefined ? '' : ' to this line'}: its author applies it by revising the proposal</div>
      <LineDiff a={line ?? ''} b={s.suggestion} />
    </div>
    {s.after ? <p>{s.after}</p> : null}
  </div>;
}

export interface ComposerProps {
  label: string;
  initial?: string;
  /** The line's own text, offered as the start of a suggested edit (new-side lines only). */
  suggestFrom?: string;
  busy: boolean;
  submitLabel: string;
  onSubmit: (text: string) => Promise<boolean>;
  onCancel: () => void;
}

/** A comment's text box: Ctrl+Enter sends, Escape cancels (focus goes back to where it came from, the caller's job). */
export function Composer({ label, initial = '', suggestFrom, busy, submitLabel, onSubmit, onCancel }: ComposerProps) {
  const [text, setText] = useState(initial);
  const [sending, setSending] = useState(false);
  const id = useId(), area = useRef<HTMLTextAreaElement>(null);
  const problem = text ? textProblem(text, SOURCE_LIMITS.commentChars, true) : null;
  const send = async () => {
    if (problem || !text.trim() || busy) return;
    setSending(true);
    const ok = await onSubmit(text);
    setSending(false);
    if (ok) setText('');
  };
  const keys = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel(); }
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void send(); }
  };
  return <div className="src-composer" onKeyDown={keys}>
    <label className="label" htmlFor={id}>{label}</label>
    <textarea ref={area} id={id} className="textarea" rows={3} value={text} autoFocus onChange={(e) => setText(e.target.value)} aria-describedby={`${id}-hint`} aria-invalid={problem ? true : undefined} disabled={busy} />
    <div className="src-composer-foot">
      <span id={`${id}-hint`} className={`tiny ${problem ? 'sy-warn' : 'faint'}`} aria-live="polite">{problem ?? 'Ctrl+Enter sends, Escape cancels.'}</span>
      <span className="grow" />
      {suggestFrom !== undefined && !text.includes('```suggestion') ? <button type="button" className="btn ghost sm" disabled={busy} onClick={() => { setText((t) => (t ? t + '\n' : '') + suggestionText(suggestFrom)); area.current?.focus(); }}>Suggest an edit</button> : null}
      <button type="button" className="btn ghost sm" onClick={onCancel} disabled={busy}>Cancel</button>
      <button type="button" className="btn primary sm" onClick={() => void send()} disabled={busy || !text.trim() || !!problem}>{sending ? 'Sending…' : submitLabel}</button>
    </div>
  </div>;
}

export interface ThreadProps {
  thread: ThreadView;
  people: People;
  /** The line the thread is on, when the diff shown holds it (for a suggested edit's comparison). */
  lineText?: string;
  canDiscuss: boolean;
  busy: boolean;
  /** Said when the thread was made on another revision than the one shown. */
  otherRev?: number;
  onReply: (threadId: string, body: string) => Promise<boolean>;
  onResolve: (threadId: string, resolved: boolean) => void;
}

export function Thread({ thread, people, lineText, canDiscuss, busy, otherRev, onReply, onResolve }: ThreadProps) {
  const [replying, setReplying] = useState(false);
  const replyBtn = useRef<HTMLButtonElement>(null);
  const where = `${thread.anchor.side === 'new' ? 'new' : 'old'} line ${thread.anchor.line} of ${thread.anchor.path}`;
  const label = `Comment thread on ${where}, ${thread.replies.length} repl${thread.replies.length === 1 ? 'y' : 'ies'}, ${thread.resolved ? 'resolved' : 'open'}`;
  const body = <>
    <div className="src-comment">
      <div className="src-chead"><ActorLabel actor={thread.by} people={people} /><When at={thread.at} />{otherRev ? <span className="src-tagline">on revision {otherRev}</span> : null}</div>
      <CommentBody body={thread.body} {...(lineText !== undefined && thread.anchor.side === 'new' ? { line: lineText } : {})} />
    </div>
    {thread.replies.map((r) => <div key={r.replyId} className="src-comment src-reply">
      <div className="src-chead"><CornerDownRight size={11} aria-hidden /><ActorLabel actor={r.by} people={people} /><When at={r.at} /></div>
      <CommentBody body={r.body} {...(lineText !== undefined && thread.anchor.side === 'new' ? { line: lineText } : {})} />
    </div>)}
    {canDiscuss ? (replying
      ? <Composer label="Reply" busy={busy} submitLabel="Reply" onSubmit={async (t) => { const ok = await onReply(thread.threadId, t); if (ok) { setReplying(false); replyBtn.current?.focus(); } return ok; }} onCancel={() => { setReplying(false); setTimeout(() => replyBtn.current?.focus(), 0); }} />
      : <div className="src-thread-actions">
        <button ref={replyBtn} type="button" className="btn ghost sm" onClick={() => setReplying(true)} disabled={busy}>Reply</button>
        <button type="button" className="btn ghost sm" onClick={() => onResolve(thread.threadId, !thread.resolved)} disabled={busy}>{thread.resolved ? <><RotateCcw size={11} aria-hidden /> Reopen</> : <><Check size={11} aria-hidden /> Resolve</>}</button>
      </div>) : null}
  </>;
  // a resolved thread folds away, still reachable by keyboard and named with its state
  return thread.resolved
    ? <details className="src-thread resolved" role="group" aria-label={label}><summary>Resolved thread on {where} ({thread.replies.length + 1} comment{thread.replies.length ? 's' : ''})</summary>{body}</details>
    : <div className="src-thread" role="group" aria-label={label}>{body}</div>;
}

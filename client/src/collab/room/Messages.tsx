import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Lock, MessageSquareReply, Pencil, SmilePlus, Trash2, X } from 'lucide-react';
import type { RoomConversationView, RoomMessageView } from '@shared/collab/room';
import { ROOM_LIMITS } from '@shared/collab/room';
import { newRequestKey } from '../api';
import { useShared } from '../../queries/shared';
import { StateTag } from '../ProjectsView';
import { shortId } from '../words';
import { roomApi, type Written } from './api';
import { messagesQuery, pendingPosts, refreshRoom, threadQuery, usePendingPosts } from './data';
import { newPost, reactionOn, readMarkerFor, runChange, sendPost } from './flows';
import {
  DELIVERY_WORDS, QUICK_REACTIONS, agentId, authorLabel, insertMention, mentionAt, mentionMatches, pendingWords, roomProblem, timeWords, visiblePending,
  type ChangeState, type PendingPost, type RoomProblem, type Who,
} from './model';
import { ChangeLine, ProblemNote, TextBody, WhoName } from './parts';
import type { RoomCtx } from './RoomTab';

/**
 * A conversation's messages, a thread, one message and the composer (package 3E). Messages, names and labels are
 * untrusted: they are rendered as text, never as markup; links open through the app's external-link handling. One of this
 * device's own messages says where it stands as the route says it (pending, accepted, delivered, read), and a post this
 * page sent says "Sending…" until the route answers: nothing says sent or saved before the route does.
 */

// ---------------------------------------------------------------- who a message names

function whoOfAuthor(ctx: RoomCtx, m: RoomMessageView): Who {
  if (m.author.agent) {
    const id = agentId(m.author.agent);
    return ctx.dir.agents.get(id) ?? { kind: 'agent', id, label: authorLabel(ctx.dir, m.author), short: shortId(m.author.agent.deviceId), you: false, ref: m.author.agent, ownerLabel: authorLabel(ctx.dir, { ...m.author, agent: null }) };
  }
  return ctx.dir.people.get(m.author.personId) ?? { kind: 'person', id: m.author.personId, label: authorLabel(ctx.dir, m.author), short: shortId(m.author.personId), you: m.author.personId === ctx.dir.me };
}
function mentionedOf(ctx: RoomCtx, m: Pick<RoomMessageView, 'mentions'>): Who[] {
  const out: Who[] = [];
  for (const p of m.mentions.people) { const w = ctx.dir.people.get(p); if (w) out.push(w); }
  for (const a of m.mentions.agents) { const w = ctx.dir.agents.get(agentId(a)); if (w) out.push(w); }
  return out;
}
const isMine = (ctx: RoomCtx, m: RoomMessageView) => (m.author.agent ? false : ctx.dir.me ? m.author.personId === ctx.dir.me : m.delivery !== null);

// ---------------------------------------------------------------- the composer

export interface ComposerProps {
  ctx: RoomCtx;
  label: string;
  /** Why this person cannot post here, said in place of the field (a viewer, a deleted thread). */
  blocked?: string | null;
  onSend: (text: string, picked: readonly Who[]) => boolean;
  autoFocus?: boolean;
}

/** The message field: Enter sends, Shift+Enter makes a new line, `@` lists the people and agents the routes name. */
export function Composer({ ctx, label, blocked, onSend, autoFocus }: ComposerProps) {
  const uid = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState('');
  const [caret, setCaret] = useState(0);
  const [picked, setPicked] = useState<Who[]>([]);
  const [active, setActive] = useState(0);
  const [closedAt, setClosedAt] = useState<number | null>(null);
  const at = mentionAt(text, caret);
  const matches = at && closedAt !== at.start ? mentionMatches(ctx.dir, at.query) : [];
  const open = matches.length > 0;
  const pick = (w: Who) => {
    if (!at) return;
    const next = insertMention(text, at.start, caret, w.label);
    setText(next.text); setCaret(next.caret); setPicked((p) => [...p, w]); setActive(0);
    requestAnimationFrame(() => { field.current?.focus(); field.current?.setSelectionRange(next.caret, next.caret); });
  };
  const send = () => {
    if (!text.trim() || text.length > ROOM_LIMITS.bodyChars) return;
    if (onSend(text, picked)) { setText(''); setPicked([]); setCaret(0); }
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pick(matches[Math.min(active, matches.length - 1)]!); return; }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setClosedAt(at?.start ?? null); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
  };
  useEffect(() => { if (autoFocus) field.current?.focus(); }, [autoFocus]);
  if (blocked) return <p className="rm-composer-blocked faint">{blocked}</p>;
  const over = text.length > ROOM_LIMITS.bodyChars;
  return <div className="rm-composer">
    {open ? <ul className="rm-mention-list" role="listbox" id={`${uid}-list`} aria-label="People and agents to mention">
      {matches.map((w, i) => <li key={w.id} id={`${uid}-opt-${i}`} role="option" aria-selected={i === active} className={i === active ? 'on' : undefined} onMouseDown={(e) => { e.preventDefault(); pick(w); }}>
        <WhoName who={w} />
      </li>)}
    </ul> : null}
    <label className="sr-only" htmlFor={`${uid}-field`}>{label}</label>
    <textarea id={`${uid}-field`} ref={field} className="textarea rm-field" rows={2} value={text} placeholder={label}
      aria-describedby={`${uid}-hint`} aria-autocomplete="list" aria-controls={open ? `${uid}-list` : undefined} aria-expanded={open} aria-activedescendant={open ? `${uid}-opt-${Math.min(active, matches.length - 1)}` : undefined}
      onChange={(e) => { setText(e.target.value); setCaret(e.target.selectionStart ?? e.target.value.length); setActive(0); }}
      onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)} onKeyDown={onKey} />
    <div className="rm-composer-foot">
      <span id={`${uid}-hint`} className="faint tiny">{over ? `${text.length - ROOM_LIMITS.bodyChars} characters over the ${ROOM_LIMITS.bodyChars} a message may have.` : 'Enter sends · Shift+Enter starts a new line · @ mentions someone'}</span>
      <span className="sr-only" aria-live="polite">{open ? `${matches.length} to mention: arrow keys choose, Enter picks.` : ''}</span>
      <span className="grow" />
      <button className="btn sm primary" disabled={!text.trim() || over} onClick={send}>Send</button>
    </div>
  </div>;
}

// ---------------------------------------------------------------- one message

interface ItemProps {
  ctx: RoomCtx;
  m: RoomMessageView;
  /** Opens the message's thread (absent inside a thread). */
  onThread?: (messageId: string) => void;
  threadOpen?: boolean;
  /** Refresh what a change to this message touches. */
  touched: { conversationId: string; threadId?: string };
}

/** One message: who, when, the text, reactions, replies, and (for one's own) edit and delete. */
export function MessageItem({ ctx, m, onThread, threadOpen, touched }: ItemProps) {
  const uid = useId();
  const who = whoOfAuthor(ctx, m);
  const mine = isMine(ctx, m);
  const [editing, setEditing] = useState<string | null>(null);
  const [picker, setPicker] = useState(false);
  const [change, setChange] = useState<ChangeState | null>(null);
  const [again, setAgain] = useState<(() => void) | null>(null);
  const mentioned = useMemo(() => mentionedOf(ctx, m), [ctx, m]);
  const can = ctx.canDiscuss && !m.deleted;
  const run = (what: string, work: (key: string) => Promise<Written>) => {
    const key = newRequestKey();
    const go = async () => {
      setAgain(null);
      const r = await runChange(what, () => work(key), setChange);
      if (!r.ok && (r.problem.kind === 'disconnected' || r.problem.kind === 'failed')) setAgain(() => () => void go());
      refreshRoom(ctx.projectId, touched);
      return r.ok;
    };
    return go();
  };
  const react = (emoji: string) => { setPicker(false); void run(reactionOn(m.reactions, emoji) ? `Reaction ${emoji}` : `Removing ${emoji}`, (key) => roomApi.react(ctx.projectId, m.messageId, emoji, reactionOn(m.reactions, emoji), key)); };
  const saveEdit = async () => {
    const body = (editing ?? '').trim();
    if (!body || body === m.body) { setEditing(null); return; }
    const people = m.mentions.people.filter((p) => { const w = ctx.dir.people.get(p); return w ? body.includes(`@${w.label}`) : false; });
    if (await run('Edit', (key) => roomApi.edit(ctx.projectId, m.messageId, { body, people, refs: m.refs, requestKey: key }))) setEditing(null);
  };
  const remove = async () => {
    const ok = await ctx.confirm({
      title: 'Delete this message?',
      message: 'Its text is removed for everyone in the conversation from now on, on every device that holds it. The conversation shows that a message was deleted, and the project’s own log keeps the original, as it keeps all history.',
      confirmLabel: 'Delete', danger: true,
    });
    if (ok) void run('Delete', (key) => roomApi.remove(ctx.projectId, m.messageId, key));
  };
  const delivery = mine && m.delivery ? DELIVERY_WORDS[m.delivery] : null;
  return <li className={`rm-msg${m.mentionsMe ? ' me' : ''}${m.deleted ? ' gone' : ''}`} aria-labelledby={`${uid}-who`}>
    <div className="rm-msg-head" id={`${uid}-who`}>
      <WhoName who={who} />
      <time className="faint" dateTime={new Date(m.at).toISOString()} title={new Date(m.at).toLocaleString()}>{timeWords(m.at)}</time>
      {m.edited && !m.deleted ? <span className="faint" title={`Edited ${m.edited} time${m.edited === 1 ? '' : 's'}`}>edited</span> : null}
      {m.mentionsMe ? <span className="rm-tag accent">mentions you</span> : null}
      {delivery ? <StateTag tone={delivery.tone} label={delivery.label} /> : null}
      {m.delivery === 'draft' && m.reason ? <span className="rm-reason">{m.reason.detail || m.reason.code}</span> : null}
    </div>
    {editing !== null ? <div className="rm-edit">
      <label className="sr-only" htmlFor={`${uid}-edit`}>Edit your message</label>
      <textarea id={`${uid}-edit`} className="textarea rm-field" rows={3} value={editing} autoFocus onChange={(e) => setEditing(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setEditing(null); } else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void saveEdit(); } }} />
      <div className="tl-row"><button className="btn sm primary" disabled={!editing.trim() || change?.step === 'sending'} onClick={() => void saveEdit()}>Send edit</button><button className="btn sm ghost" onClick={() => setEditing(null)}>Cancel</button><span className="faint tiny">Esc cancels. Agents a message asked are never changed by an edit.</span></div>
    </div> : <div className="rm-msg-body">{m.deleted ? <span className="faint">This message was deleted.</span> : <TextBody text={m.body} mentioned={mentioned} me={ctx.dir.me} />}</div>}
    {m.reactions.length || (can && editing === null) ? <div className="rm-msg-foot">
      {m.reactions.map((r) => <button key={r.emoji} className={`rm-react${r.mine ? ' mine' : ''}`} aria-pressed={r.mine} disabled={!can}
        aria-label={`${r.emoji}: ${r.people.length} ${r.people.length === 1 ? 'person' : 'people'}${r.mine ? ', you among them. Remove yours' : '. Add yours'}`}
        onClick={() => react(r.emoji)}><span aria-hidden>{r.emoji}</span> {r.people.length}</button>)}
      {can && editing === null ? <span className="rm-msg-actions">
        <button className="btn sm ghost icon" aria-label="React" aria-expanded={picker} title="React" onClick={() => setPicker((v) => !v)}><SmilePlus size={13} aria-hidden /></button>
        {picker ? <span className="rm-picker" role="group" aria-label="Reactions">{QUICK_REACTIONS.map((e) => <button key={e} className="btn sm ghost" aria-label={`React with ${e}`} onClick={() => react(e)}>{e}</button>)}</span> : null}
        {onThread && !m.parentId ? <button className="btn sm ghost" aria-expanded={threadOpen} onClick={() => onThread(m.messageId)}><MessageSquareReply size={13} aria-hidden /> {m.replies ? `${m.replies} repl${m.replies === 1 ? 'y' : 'ies'}` : 'Reply'}</button> : null}
        {mine ? <>
          <button className="btn sm ghost icon" aria-label="Edit your message" title="Edit" onClick={() => setEditing(m.body)}><Pencil size={13} aria-hidden /></button>
          <button className="btn sm ghost icon" aria-label="Delete your message" title="Delete" onClick={() => void remove()}><Trash2 size={13} aria-hidden /></button>
        </> : null}
      </span> : null}
      {!can && onThread && m.replies && !m.parentId ? <button className="btn sm ghost" aria-expanded={threadOpen} onClick={() => onThread(m.messageId)}>{`${m.replies} repl${m.replies === 1 ? 'y' : 'ies'}`}</button> : null}
    </div> : null}
    {change ? <div className="rm-msg-change"><ChangeLine state={change} onDismiss={() => { setChange(null); setAgain(null); }} />{again ? <button className="btn sm" onClick={again}>Try again</button> : null}</div> : null}
  </li>;
}

/** A post this page sent and the conversation does not hold yet: its text, "Sending…" or the route's answer, and Try again. */
export function PendingItem({ ctx, post }: { ctx: RoomCtx; post: PendingPost }) {
  const w = pendingWords(post);
  const me: Who = ctx.dir.me ? ctx.dir.people.get(ctx.dir.me) ?? { kind: 'person', id: ctx.dir.me, label: 'You', short: '', you: true } : { kind: 'person', id: 'you', label: 'You', short: '', you: true };
  return <li className={`rm-msg pending ${post.state}`}>
    <div className="rm-msg-head"><WhoName who={me} /><StateTag tone={w.tone} label={w.label} /></div>
    <div className="rm-msg-body"><TextBody text={post.body} /></div>
    {post.state === 'failed' && post.problem ? <div className="rm-msg-change">
      <p className="rm-reason">{post.problem.message}{post.problem.next ? ` ${post.problem.next}` : ''}</p>
      <div className="tl-row">
        {post.problem.kind !== 'refused' || post.problem.code === 'FORBIDDEN' ? <button className="btn sm" onClick={() => void sendPost(roomApi, pendingPosts, post).then(() => refreshRoom(ctx.projectId, { conversationId: post.conversationId, ...(post.parentId ? { threadId: post.parentId } : {}) }))}>Try again</button> : null}
        <button className="btn sm ghost" onClick={() => pendingPosts.drop(post.key)}>Discard</button>
      </div>
    </div> : null}
  </li>;
}

/** Sends from a composer: the post shows at once as "Sending…", then as the route says. */
function usePost(ctx: RoomCtx, conversationId: string, parentId: string | null) {
  return (text: string, picked: readonly Who[]) => {
    const post = newPost({ projectId: ctx.projectId, conversationId, parentId, text, picked });
    if (!post) return false;
    void sendPost(roomApi, pendingPosts, post).then(() => refreshRoom(ctx.projectId, { conversationId, ...(parentId ? { threadId: parentId } : {}) }));
    return true;
  };
}

// ---------------------------------------------------------------- a conversation

/** Keeps a list scrolled to its end when it was at the end, as new messages arrive. */
function useStickToEnd(dep: unknown) {
  const ref = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, [dep]);
  const onScroll = () => { const el = ref.current; if (el) atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48; };
  return { ref, onScroll };
}

export function ConversationView({ ctx, conversation, threadId, onThread }: { ctx: RoomCtx; conversation: RoomConversationView; threadId: string | null; onThread: (messageId: string | null) => void }) {
  const q = messagesQuery(ctx.projectId, conversation.conversationId);
  const { data } = useShared(q, ctx.visible);
  const pending = usePendingPosts();
  const [older, setOlder] = useState<{ conversationId: string; messages: RoomMessageView[]; next: string | null } | null>(null);
  const [olderBusy, setOlderBusy] = useState(false);
  const [olderProblem, setOlderProblem] = useState<RoomProblem | null>(null);
  const page = data?.value;
  const earlier = older?.conversationId === conversation.conversationId ? older : null;
  // newest first from the route: shown oldest first, each message once
  const shown = useMemo(() => {
    const seen = new Set<string>();
    return [...(page?.messages ?? []), ...(earlier?.messages ?? [])].filter((m) => (seen.has(m.messageId) ? false : (seen.add(m.messageId), true))).reverse();
  }, [page, earlier]);
  const waiting = visiblePending(pending.filter((p) => p.projectId === ctx.projectId), shown, { conversationId: conversation.conversationId, parentId: null });
  useEffect(() => { if (page) pendingPosts.settle(new Set(page.messages.map((m) => m.messageId))); }, [page]);

  // where the unread ones began when the conversation was opened (a line before them; it stays until another is opened)
  const [unreadAtOpen] = useState(conversation.unread);
  const dividerAt = useMemo(() => {
    if (!unreadAtOpen) return -1;
    let n = 0;
    for (let i = shown.length - 1; i >= 0; i--) { if (!isMine(ctx, shown[i]!)) n++; if (n === unreadAtOpen) return i; }
    return -1;
  }, [shown, unreadAtOpen, ctx]);

  // read marker: up to the newest message the host gave this device (never a pending one), once each, while visible
  const lastMarked = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!ctx.visible || !page) return;
    const newest = page.messages.find((m) => m.delivery === null || m.delivery === 'delivered' || m.delivery === 'read')?.messageId ?? null;
    const id = readMarkerFor(conversation, newest, lastMarked.current);
    if (!id) return;
    lastMarked.current = id;
    roomApi.read(ctx.projectId, conversation.conversationId, id).then(() => refreshRoom(ctx.projectId), () => { /* the count stays; it is tried again with the next message */ });
  }, [ctx.visible, ctx.projectId, page, conversation]);

  const loadEarlier = async () => {
    const before = earlier ? earlier.next : page?.next;
    if (!before) return;
    setOlderBusy(true); setOlderProblem(null);
    try { const r = await roomApi.messages(ctx.projectId, conversation.conversationId, before); setOlder({ conversationId: conversation.conversationId, messages: [...(earlier?.messages ?? []), ...r.messages], next: r.next }); } catch (e) { setOlderProblem(roomProblem(e)); } finally { setOlderBusy(false); }
  };
  const more = earlier ? earlier.next : page?.next;
  const stick = useStickToEnd(shown.length + waiting.length);
  const send = usePost(ctx, conversation.conversationId, null);
  const title = conversation.conversationId === 'main' ? conversation.title || 'Project conversation' : conversation.title;

  return <section className="rm-conv" aria-label={`Conversation: ${title}`}>
    <header className="rm-conv-head">
      <h4>{title}</h4>
      {conversation.restricted ? <span className="rm-tag"><Lock size={11} aria-hidden /> Only some members see this</span> : <span className="faint tiny">Everyone in the project</span>}
      <span className="grow" />
      <span className="faint tiny">{`${conversation.messages} message${conversation.messages === 1 ? '' : 's'}`}</span>
    </header>
    <div className="rm-msgs" ref={stick.ref} onScroll={stick.onScroll} tabIndex={0} aria-label={`Messages in ${title}`}>
      {!data ? <p className="rm-quiet" role="status">Reading messages…</p> : !page ? (data.problem ? <ProblemNote problem={data.problem} onRetry={() => q.refresh()} what="this conversation" /> : null) : <>
        {data.problem ? <ProblemNote problem={data.problem} onRetry={() => q.refresh()} stale what="this conversation" /> : null}
        {more ? <div className="rm-earlier"><button className="btn sm ghost" disabled={olderBusy} onClick={() => void loadEarlier()}>{olderBusy ? 'Reading…' : 'Show earlier messages'}</button></div> : null}
        {olderProblem ? <ProblemNote problem={olderProblem} onRetry={() => void loadEarlier()} what="earlier messages" /> : null}
        {!more && ctx.history === 'partial' ? <p className="rm-history faint tiny">Earlier messages are not on this PC.</p> : null}
        {shown.length || waiting.length ? <ul className="rm-msg-list">
          {shown.map((m, i) => <FragmentWithDivider key={m.messageId} divider={i === dividerAt}><MessageItem ctx={ctx} m={m} onThread={(id) => onThread(id === threadId ? null : id)} threadOpen={threadId === m.messageId} touched={{ conversationId: conversation.conversationId }} /></FragmentWithDivider>)}
          {waiting.map((p) => <PendingItem key={p.key} ctx={ctx} post={p} />)}
        </ul> : <div className="rm-empty"><b>No messages yet</b><p className="faint">{ctx.canDiscuss ? 'Say the first thing: everyone who can see this conversation reads it.' : 'Nothing has been said here yet.'}</p></div>}
      </>}
    </div>
    <Composer ctx={ctx} label={`Message ${title}`} blocked={ctx.canDiscuss ? null : 'Viewers read the room. They do not post. An owner can change your role.'} onSend={send} />
  </section>;
}

function FragmentWithDivider({ divider, children }: { divider: boolean; children: ReactNode }) {
  return <>{divider ? <li className="rm-divider" role="separator" aria-label="New messages since you last read"><span>New</span></li> : null}{children}</>;
}

// ---------------------------------------------------------------- a thread

export function ThreadView({ ctx, conversationId, messageId, onClose }: { ctx: RoomCtx; conversationId: string; messageId: string; onClose: () => void }) {
  const q = threadQuery(ctx.projectId, messageId);
  const { data } = useShared(q, ctx.visible);
  const pending = usePendingPosts();
  const head = useRef<HTMLHeadingElement>(null);
  useEffect(() => { head.current?.focus(); }, [messageId]);
  const t = data?.value;
  const replies = t?.replies ?? [];
  const waiting = visiblePending(pending.filter((p) => p.projectId === ctx.projectId), replies, { conversationId, parentId: messageId });
  useEffect(() => { if (t) pendingPosts.settle(new Set(t.replies.map((m) => m.messageId))); }, [t]);
  const stick = useStickToEnd(replies.length + waiting.length);
  const send = usePost(ctx, conversationId, messageId);
  return <section className="rm-thread" aria-label="Thread" onKeyDown={(e) => { if (e.key === 'Escape' && !(e.target as HTMLElement).closest('textarea')) { e.preventDefault(); onClose(); } }}>
    <header className="rm-conv-head">
      <h4 tabIndex={-1} ref={head}>Thread</h4>
      <span className="grow" />
      <button className="btn sm ghost icon" aria-label="Close the thread" title="Close (Esc)" onClick={onClose}><X size={14} aria-hidden /></button>
    </header>
    <div className="rm-msgs" ref={stick.ref} onScroll={stick.onScroll}>
      {!data ? <p className="rm-quiet" role="status">Reading the thread…</p> : !t ? (data.problem ? <ProblemNote problem={data.problem} onRetry={() => q.refresh()} what="this thread" /> : null) : <>
        {data.problem ? <ProblemNote problem={data.problem} onRetry={() => q.refresh()} stale what="this thread" /> : null}
        <ul className="rm-msg-list">
          <MessageItem ctx={ctx} m={t.root} touched={{ conversationId, threadId: messageId }} />
          <li className="rm-divider quiet" role="separator" aria-label={`${replies.length} replies`}><span>{replies.length ? `${replies.length} repl${replies.length === 1 ? 'y' : 'ies'}` : 'No replies yet'}</span></li>
          {replies.map((m) => <MessageItem key={m.messageId} ctx={ctx} m={m} touched={{ conversationId, threadId: messageId }} />)}
          {waiting.map((p) => <PendingItem key={p.key} ctx={ctx} post={p} />)}
        </ul>
      </>}
    </div>
    <Composer ctx={ctx} label="Reply in this thread" blocked={!ctx.canDiscuss ? 'Viewers read the room. They do not post.' : t?.root.deleted ? 'This thread’s first message was deleted. It takes no more replies.' : null} onSend={send} autoFocus={false} />
  </section>;
}

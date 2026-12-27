import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MessagesSquare, Search } from 'lucide-react';
import { Conversation, ProviderMark, StateDot } from '../agents/AgentsView';
import { agentsComplete, agentsQuery, useAgentsList, useAgentsNeed } from '../queries/shared';
import { relTime } from '../components/ui';
import { dock } from '../workspaces/dock';
import type { PanelProps } from './types';
import { api } from '../api';
import type { AgentSummary } from '@shared/types';
import { ManagedConversation } from '../agents/ManagedConversation';
import { useWorkspaces } from '../workspaces/store';
import { useHostWorkspaceId } from '../workspaces/host';
import { ConversationTabs } from './ConversationTabs';
import { useGlide } from '../ui/glide';
import { Highlight, saysNothingFound } from '../ui/search';
import type { SideState } from './side-work';

/**
 * One session's conversation: the full transcript, tool records, the composer with the existing send paths and their
 * confirmations, and the details. Its send target is pinned: nothing about the workspace changes which session this
 * panel writes to. Two panels of the same session share one draft and one send lock; a fork opens in its own panel.
 */
export default function ConversationPanel({ panelId, params, setParams, setTitle, visible }: PanelProps<{ sessionKey?: string; title?: string; scrollTop?: number; followTail?: boolean; side?: SideState; work?: SideState }>) {
  const key = params.sessionKey;
  // the poll keeps this conversation's row whatever its age (upgrade plan 0.4b: the short list leaves out sessions that ended over a day ago)
  useAgentsNeed({ key });
  const { data: list, error } = useAgentsList();
  const [exact, setExact] = useState<AgentSummary>(), [lookupError, setLookupError] = useState('');
  const listed = useMemo(() => (key ? list?.agents.find((a) => a.key.toLowerCase() === key.toLowerCase()) : undefined), [list, key]);
  useEffect(() => {
    let live = true; setExact(undefined); setLookupError('');
    if (key && !listed) { const at = key.indexOf(':'), provider = key.slice(0, at); if (provider === 'claude' || provider === 'codex') void api.agent(provider, key.slice(at + 1)).then((r) => { if (live) setExact(r.agent); }).catch((e) => { if (live) setLookupError(e.message); }); }
    return () => { live = false; };
  }, [key, listed]);
  const agent = listed ?? exact;

  useEffect(() => {
    const t = agent?.title ?? params.title;
    if (t) setTitle(t.length > 48 ? `${t.slice(0, 46)}…` : t);
    else setTitle('Conversation');
  }, [agent?.title, params.title, setTitle]);
  // a shown managed conversation leads the workspace's follow-mode agent panels when no team does (store.ts convoFocus)
  const wsId = useHostWorkspaceId();
  useEffect(() => {
    if (visible && wsId && agent?.managedId) useWorkspaces.getState().setConvoFocus(wsId, agent.managedId);
  }, [visible, wsId, agent?.managedId]);
  // remember the session's title with the panel, so a reopened panel is labelled before the list loads
  useEffect(() => {
    if (agent?.title && agent.title !== params.title) setParams({ title: agent.title });
  }, [agent?.title, params.title, setParams]);

  const onSide = useCallback((side: SideState) => setParams({ side }), [setParams]);
  const onWork = useCallback((work: SideState) => setParams({ work }), [setParams]);

  if (!key) return <SessionPicker onPick={(k, title) => setParams({ sessionKey: k, title })} />;
  if (!agent) {
    if (!lookupError && !error) return <div className="sw-quiet pulse">Loading the conversation…</div>;
    return (
      <div className="sw-panel-unavailable" role="note">
        <MessagesSquare size={20} aria-hidden />
        <p>
          {lookupError || error || 'This conversation’s record isn’t available.'} The panel stays on the conversation it was opened for.
        </p>
        <button className="btn sm" onClick={() => setParams({ sessionKey: undefined, title: undefined, side: undefined, work: undefined })}>
          Choose another conversation
        </button>
      </div>
    );
  }
  const pendingStart = agent.sessionId.startsWith('turn_');
  // in the workspace frame the conversation sits under its Conversation, Tasks and Sources tabs (ConversationTabs); the
  // side panel's open or closed choice is kept with the panel, which is pinned to this one conversation, as its scroll is
  // (slice 4) the work view's open or closed choice likewise (`work`); a managed conversation names its managed id, so its
  // changes can be found in its team's integration when it is a teammate
  const tabbed = (body: React.ReactNode) => (document.documentElement.hasAttribute('data-frame') ? <ConversationTabs sessionKey={agent.key} managedId={agent.managedId} visible={visible} side={params.side} onSide={onSide} work={params.work} onWork={onWork}>{body}</ConversationTabs> : body);
  if (agent.managedId) return tabbed(<ManagedConversation key={agent.managedId} id={agent.managedId} visible={visible} scrollTop={params.scrollTop} followTail={params.followTail} saveScroll={setParams} />);
  return tabbed(
    <div className="sw-fill sw-convo">
      <Conversation
        key={agent.key}
        agent={agent}
        docked
        simple
        visible={visible}
        onChanged={() => agentsQuery.refresh()}
        onSelect={(next) => {
          // a new agent's session reporting its real id is this same conversation; a fork is another one, opened beside
          if (pendingStart) setParams({ sessionKey: next });
          else dock.open('conversation', { sessionKey: next }, { position: { referencePanel: panelId, direction: 'right' } });
        }}
      />
    </div>
  );
}

/** Choosing which session this panel shows. Picking only opens its conversation; nothing is sent or started. */
function SessionPicker({ onPick }: { onPick: (key: string, title: string) => void }) {
  // any session can be chosen here, finished long ago or not: while it is on screen the poll brings every session
  useAgentsNeed({ all: true });
  const { data: polled } = useAgentsList();
  const list = agentsComplete(polled) ? polled : undefined;
  const [q, setQ] = useState('');
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (list?.agents ?? []).filter((a) => !needle || a.title.toLowerCase().includes(needle) || (a.cwd ?? '').toLowerCase().includes(needle)).slice(0, 60);
  }, [list, q]);
  // one hover highlight glides between the sessions (UI package 2, ui/glide.ts)
  const rows = useRef<HTMLDivElement>(null);
  useGlide(rows, { rows: '.sw-agent-main', className: 'g-pick' });
  const needle = q.trim();
  return (
    <div className="sw-fill sw-picker">
      <header className="sw-ph">
        <MessagesSquare size={15} aria-hidden />
        <span className="sw-ph-title">Choose a conversation</span>
      </header>
      <label className="sw-search-field">
        <Search size={13} aria-hidden />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a conversation" aria-label="Find a conversation" autoFocus />
      </label>
      <div className="sw-picker-list" role="list" ref={rows}>
        {!list ? <div className="sw-quiet pulse">Looking for conversations…</div> : null}
        {/* "no session matches" only once the query means something (UI package 2); a shorter one asks for a little more */}
        {list && !shown.length ? <div className="sw-quiet">{!needle || saysNothingFound(needle) ? 'No conversation matches.' : 'Keep typing to find a conversation.'}</div> : null}
        {shown.map((a) => (
          <button key={a.key} role="listitem" className={`sw-agent-main s-${a.state}`} onClick={() => onPick(a.key, a.title)}>
            <ProviderMark p={a.provider} />
            <span className="sw-agent-text">
              <span className="sw-agent-title">
                <StateDot s={a.state} /> <span className="t">{needle ? <Highlight text={a.title} words={[needle]} /> : a.title}</span>
              </span>
              <span className="sw-agent-meta">
                {a.cwd ? a.cwd.split(/[\\/]/).filter(Boolean).slice(-1)[0] : '—'} · {relTime(a.lastActivityAt)}
              </span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

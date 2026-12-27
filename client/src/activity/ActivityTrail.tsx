import { moduleOn } from '../modules';
import { useEffect, useMemo, useState } from 'react';
import { Activity, Crosshair, Ellipsis, Eye, FilePen, FileText, LocateFixed, MessageSquareText, Search, SquareTerminal, Wrench } from 'lucide-react';
import type { ActivityEvent, ActivityEvidence, ActivityFeed, ActivitySessionView } from '@shared/activity';
import { lineStat, opLabel, targetLabel, WINDOW_CHOICES } from '@shared/activity';
import { api, ApiError } from '../api';
import { useApp, type AgentFocus } from '../store';
import { ProviderAvatar } from './ProviderAvatar';
import { EmptyState } from '../components/EmptyState';
import { providerName } from '../agents/capability';
import { ago, agoShort, KIND_GROUPS, REASON_LABEL, type NotDrawn } from './overlay';
import { useGlideRef } from '../ui/glide';

/**
 * The activity feed (docs/LIVE-ACTIVITY.md; the 2026-10-07 concept's "Activity Feed"): what was observed, newest first,
 * each with its agent, operation, target, time and a status no stronger than its evidence. Selecting a row shows its
 * evidence in the file preview, read-only, with a path into the session's own conversation at that record. It never
 * sends, applies, reverts or fixes anything.
 */

export function opIcon(e: Pick<ActivityEvent, 'category'>, size = 12) {
  switch (e.category) {
    case 'read':
      return <FileText size={size} />;
    case 'search':
      return <Search size={size} />;
    case 'edit':
      return <FilePen size={size} />;
    case 'command':
      return <SquareTerminal size={size} />;
    case 'tool':
      return <Wrench size={size} />;
    default:
      return <Activity size={size} />;
  }
}

/** Which colour a row's edge and its operation take: the concept's legend, by outcome. */
export function feedTone(e: Pick<ActivityEvent, 'status' | 'category' | 'change'>): 'read' | 'search' | 'pending' | 'applied' | 'failed' | 'quiet' {
  if (e.status === 'failed' || e.status === 'declined' || e.change?.applied === 'failed' || e.change?.applied === 'declined') return 'failed';
  if (e.status === 'requested' || e.status === 'running') return 'pending';
  if (e.category === 'edit') return e.change?.applied === 'confirmed' ? 'applied' : 'quiet';
  if (e.category === 'command') return e.status === 'succeeded' ? 'applied' : 'quiet';
  if (e.category === 'read') return 'read';
  if (e.category === 'search') return 'search';
  return 'quiet';
}

/** "+12 −3": lines the provider recorded for an applied change. */
export function LineStat({ add, del }: { add: number; del: number }) {
  return (
    <span className="line-stat" aria-label={`${add} line${add === 1 ? '' : 's'} added, ${del} removed`}>
      <b className="add">+{add}</b> <b className="del">−{del}</b>
    </span>
  );
}

/**
 * Where the session's conversation opens for an event: the evidence's answer once it is read, otherwise the record's own
 * place. A sub-agent's record is not in the conversation, so without the evidence it opens at the latest record.
 */
export function openAt(e: ActivityEvent, ev?: ActivityEvidence): Omit<AgentFocus, 'key' | 'seq'> {
  const o = ev?.open ?? (e.source.subagent ? {} : { offset: e.source.offset, eventId: e.source.eventId, callId: e.callId });
  return { ...(o.offset !== undefined ? { offset: o.offset } : {}), ...(o.eventId ? { eventId: o.eventId } : {}), ...(o.callId && !e.source.subagent ? { callId: o.callId } : {}) };
}

/** "15 min", "6 h", "7 days": a time window in minutes, as the filters and the panel's header say it. */
export const windowLabel = (m: number): string => (m < 60 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days`);

const clock = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const whenOf = (e: ActivityEvent) => (e.status === 'requested' || e.status === 'running' ? e.at : (e.endedAt ?? e.at));

export interface RowAction {
  key: string;
  label: string;
  onSelect: () => void;
}

/**
 * One feed card: agent and its session's title, operation, target, lines changed, time; its "⋯" holds the other ways out.
 * With `onActivate` (Live Activity, 2026-11-03) a click opens the conversation at this record instead of only selecting.
 */
export function ActivityRow({ e, session, open, onToggle, onActivate, onHover, compact, menu }: { e: ActivityEvent; session?: ActivitySessionView; open?: boolean; onToggle?: () => void; onActivate?: () => void; onHover?: (id?: string) => void; compact?: boolean; menu?: RowAction[] }) {
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => {
    if (!menuOpen) return;
    const close = (ev: Event) => {
      if (ev instanceof KeyboardEvent ? ev.key === 'Escape' : !(ev.target as HTMLElement | null)?.closest('.act-menu')) setMenuOpen(false);
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', close);
    };
  }, [menuOpen]);
  const tone = feedTone(e);
  const stat = lineStat(e);
  const when = whenOf(e);
  const title = `${e.summary}${session?.title ? `\nConversation: ${session.title}` : ''}\nRecorded ${new Date(e.at).toLocaleString()} · observed ${new Date(e.observedAt).toLocaleString()}${e.late ? '\nRecorded while Lattice Aspect wasn\'t watching, and read afterwards.' : ''}`;
  if (compact) {
    return (
      <button className={`act-mini-row tone-${tone} ${open ? 'open' : ''}`} onClick={onToggle} title={title} disabled={!onToggle}>
        <span className={`act-mini-ico c-${e.category}`}>{opIcon(e, 11)}</span>
        <span className="act-mini-op">{opLabel(e)}</span>
        <span className="act-mini-t">{targetLabel(e, 44)}</span>
        {stat ? <LineStat add={stat.add} del={stat.del} /> : null}
        <time dateTime={when}>{agoShort(when)}</time>
      </button>
    );
  }
  return (
    <div className={`act-card tone-${tone} ${open ? 'open' : ''} ${e.sidechain ? 'side' : ''}`} onPointerEnter={() => onHover?.(e.id)} onPointerLeave={() => onHover?.(undefined)}>
      <button className="act-card-main" onClick={onActivate ?? onToggle} onFocus={() => onHover?.(e.id)} onBlur={() => onHover?.(undefined)} aria-pressed={!onActivate && onToggle ? !!open : undefined} title={onActivate ? `${title}
Open the conversation at this record` : title}>
        <ProviderAvatar provider={e.provider} size={30} />
        <span className="act-body">
          <span className="act-l1">
            <b className="act-who">{providerName(e.provider)}</b>
            {session?.title ? <span className="act-sess">{session.title}</span> : null}
            {e.sidechain ? <i className="act-side">sub-agent</i> : null}
          </span>
          <span className="act-l2">
            <span className={`act-op t-${tone}`}>{opLabel(e)}</span> {targetLabel(e, 72)}
          </span>
        </span>
        <span className="act-end">
          {stat ? <LineStat add={stat.add} del={stat.del} /> : null}
          <time dateTime={when}>{agoShort(when)}</time>
        </span>
      </button>
      {menu?.length ? (
        <div className="act-menu">
          <button className="act-kebab" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((o) => !o)} aria-label="More for this activity">
            <Ellipsis size={15} />
          </button>
          {menuOpen ? (
            <div className="act-menu-list" role="menu">
              {menu.map((m) => (
                <button
                  key={m.key}
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    m.onSelect();
                  }}
                >
                  {m.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export interface TrailProps {
  feed?: ActivityFeed;
  error?: string;
  on: boolean;
  onTurnOn: () => void;
  windowMin: number;
  onWindow: (m: number) => void;
  groups: string[];
  onGroups: (g: string[]) => void;
  session?: string;
  onSession: (k?: string) => void;
  follow: boolean;
  onFollow: (on: boolean) => void;
  notDrawn: NotDrawn[];
  openId?: string;
  onOpen: (id?: string) => void;
  onHover: (id?: string) => void;
  /** Open the "not on this map" list (from the map's own counter). */
  showNotDrawn?: number;
  /** Show the window, kinds and Follow (behind the feed's filter icon). */
  filters?: boolean;
  /** Each card's "⋯": what to do with it. */
  rowMenu?: (e: ActivityEvent) => RowAction[];
  /** A card's click, when it should do more than select it (Live Activity opens the conversation at the record). */
  rowActivate?: (e: ActivityEvent) => void;
}

export function ActivityTrail(p: TrailProps) {
  const [showNotDrawn, setShowNotDrawn] = useState(false);
  const [showChanges, setShowChanges] = useState(false);
  useEffect(() => {
    if (p.showNotDrawn) setShowNotDrawn(true);
  }, [p.showNotDrawn]);
  const f = p.feed;
  const sessions = useMemo(() => new Map((f?.sessions ?? []).map((s) => [s.key, s])), [f?.sessions]);
  const events = useMemo(() => (f?.events ?? []).filter((e) => !p.session || e.sessionKey === p.session), [f?.events, p.session]);
  const byId = useMemo(() => new Map((f?.events ?? []).map((e) => [e.id, e])), [f?.events]);
  if (!p.on) {
    return (
      <div className="act-off">
        <p>Live Activity shows on this map the files and commands your agents are reading, searching, changing and running, with the details of each. It only reads their records.</p>
        <button className="btn sm primary" onClick={p.onTurnOn}>
          <Eye size={13} /> Turn on Live Activity
        </button>
      </div>
    );
  }
  if (f && !f.enabled) return <div className="act-off">{f.disabledReason ?? 'Live Activity is off.'}</div>;
  const toggleGroup = (g: string) => p.onGroups(p.groups.includes(g) ? p.groups.filter((x) => x !== g) : [...p.groups, g]);
  const cov = f?.coverage;
  const notDrawn = p.notDrawn.filter((n) => !p.session || byId.get(n.eventId)?.sessionKey === p.session);
  const gapsBefore = (e: ActivityEvent, prev?: ActivityEvent) => (f?.gaps ?? []).filter((g) => g.to > e.at && (!prev || g.to <= prev.at));
  return (
    <div className="act-trail">
      {p.filters ? (
      <>
      <div className="act-filters">
        <select className="select act-window" value={p.windowMin} onChange={(e) => p.onWindow(Number(e.target.value))} aria-label="Time window">
          {WINDOW_CHOICES.map((m) => {
            // a window longer than what the service keeps is offered but disabled, with how much is kept (2026-11-03)
            const kept = cov?.retentionHours;
            const off = kept !== undefined && m > kept * 60;
            return (
              <option key={m} value={m} disabled={off} title={off ? `Lattice Aspect keeps ${windowLabel(kept * 60)} of activity.` : undefined}>
                {windowLabel(m)}
                {off ? ' (not kept)' : ''}
              </option>
            );
          })}
        </select>
        <label className={`act-follow ${p.session ? '' : 'off'}`} title={p.session ? 'Move the map to this agent’s newest activity as it happens' : 'Select an agent to follow it'}>
          <input type="checkbox" checked={p.follow && !!p.session} disabled={!p.session} onChange={(e) => p.onFollow(e.target.checked)} />
          <Crosshair size={12} /> Follow
        </label>
      </div>
      <div className="act-kinds" role="group" aria-label="Operations shown">
        {KIND_GROUPS.map((g) => (
          <button key={g.key} className={`chip ${p.groups.includes(g.key) ? 'on' : ''}`} aria-pressed={p.groups.includes(g.key)} onClick={() => toggleGroup(g.key)}>
            {g.label}
          </button>
        ))}
      </div>
      </>
      ) : null}
      <div className="act-scroll">
      <div className="act-rows" role="list" aria-label="Recent activity">
        {p.error ? <div className="act-empty err">Activity could not be read: {p.error}</div> : !f ? <div className="act-empty pulse">Reading activity…</div> : null}
        {f && !events.length ? (
          <EmptyState icon={Activity} title={p.session ? 'Nothing observed from this agent in this window' : 'Nothing observed here in this window'} hint="No file or command activity in this time. That doesn't mean idle: an agent whose conversation can't be read shows its state as unknown." />
        ) : null}
        {events.map((e, i) => (
          <div key={e.id} role="listitem">
            {gapsBefore(e, events[i - 1]).map((g) => (
              <div key={g.from} className="act-gap" title={g.why}>
                Not watched {clock(g.from)}–{clock(g.to)}
              </div>
            ))}
            <ActivityRow e={e} session={sessions.get(e.sessionKey)} open={p.openId === e.id} onToggle={() => p.onOpen(p.openId === e.id ? undefined : e.id)} onActivate={p.rowActivate ? () => p.rowActivate!(e) : undefined} onHover={p.onHover} menu={p.rowMenu?.(e)} />
          </div>
        ))}
        {f && f.total > f.events.length ? <div className="act-note">Showing the newest {f.events.length} of {f.total}.</div> : null}
      </div>
      {notDrawn.length ? (
        <div className="act-extra">
          <button className="act-extra-head" onClick={() => setShowNotDrawn((v) => !v)} aria-expanded={showNotDrawn}>
            Not on this map ({notDrawn.length})
          </button>
          {showNotDrawn ? (
            <ul>
              {notDrawn.slice(0, 60).map((n) => {
                const e = byId.get(n.eventId);
                return (
                  <li key={`${n.eventId}-${n.reason}`}>
                    <button className="act-mini" onClick={() => p.onOpen(n.eventId)} title={n.detail}>
                      <span>{e?.summary ?? n.eventId}</span>
                      <em>{REASON_LABEL[n.reason]}</em>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}
      {f?.unattributed.length || f?.olderChanges ? (
        <div className="act-extra">
          <button className="act-extra-head" onClick={() => setShowChanges((v) => !v)} aria-expanded={showChanges} title="Files git shows as changed that no observed agent's record accounts for. Nobody is credited with them.">
            Changed, by no observed agent ({f.unattributed.length})
          </button>
          {showChanges ? (
            <ul>
              {f.unattributed.map((u) => (
                <li key={u.path} className="act-change">
                  <span className="mono">{u.rel}</span>
                  <em>
                    {u.status} · {ago(u.mtime)}
                  </em>
                </li>
              ))}
              {f.olderChanges ? <li className="act-note">{f.olderChanges} older uncommitted change{f.olderChanges === 1 ? '' : 's'} (before this window).</li> : null}
            </ul>
          ) : null}
        </div>
      ) : null}
      <div className="act-coverage" role="status">
        {f ? (
          <>
            <span>
              {f.total} operation{f.total === 1 ? '' : 's'} · {cov?.sources ?? 0} transcript{cov?.sources === 1 ? '' : 's'} read{cov?.lastCollectedAt ? ` ${agoShort(cov.lastCollectedAt)}` : ''}
              {cov?.partialSources ? ` · ${cov.partialSources} from part way` : ''}
              {cov?.unavailableSources ? ` · ${cov.unavailableSources} unavailable` : ''}
            </span>
            <span className={cov?.liveFeed.claude === 'unavailable' ? 'warn' : undefined}>Claude live status {cov?.liveFeed.claude === 'reported' ? 'reported' : 'unavailable'} · Codex from its conversation files · other AI tools from their events during replies the app runs</span>
            {p.session && sessions.get(p.session)?.coverage.transcript === 'runtime-events' ? <span>{sessions.get(p.session)!.coverage.detail}</span> : null}
            {f.notes.slice(0, 2).map((n, i) => (
              <span key={i}>{n}</span>
            ))}
          </>
        ) : null}
      </div>
      </div>
    </div>
  );
}

/** One agent's recent activity, for the conversation's details and other compact places. */
export function SessionActivity({ sessionKey, projectId, onFocus }: { sessionKey: string; projectId?: string; onFocus?: (e: ActivityEvent) => void }) {
  const openLiveActivity = useApp((s) => s.openLiveActivity);
  const [feed, setFeed] = useState<ActivityFeed | undefined>();
  const [err, setErr] = useState<string | undefined>();
  // nothing is asked, and nothing shown, while the Live Activity module is off (upgrade plan 5.2)
  const on = moduleOn('activity');
  // the compact rows share one gliding highlight (UI package 3); a row that opens nothing is disabled and takes none
  const glide = useGlideRef({ rows: '.act-mini-row', className: 'g-row' });
  useEffect(() => {
    if (!on) return;
    let alive = true;
    let timer = 0;
    const load = async () => {
      try {
        const f = await api.activityFeed({ session: sessionKey, window: 360, kinds: ['read', 'search', 'edit', 'command', 'failure'], limit: 12 });
        if (alive) {
          setFeed(f);
          setErr(undefined);
        }
      } catch (e) {
        if (alive) setErr(e instanceof ApiError ? e.message : (e as Error).message);
      } finally {
        if (alive) timer = window.setTimeout(load, document.hidden ? 15000 : 8000);
      }
    };
    void load();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [sessionKey, on]);
  const s = feed?.sessions.find((x) => x.key === sessionKey);
  const where = projectId ?? feed?.events.find((e) => e.target.projectId)?.target.projectId;
  if (!on) return null;
  if (err) return <div className="faint small">Activity could not be read: {err}</div>;
  if (!feed) return <div className="faint small pulse">Reading…</div>;
  if (!feed.enabled) return <div className="faint small">{feed.disabledReason}</div>;
  return (
    <div className="act-session" ref={glide}>
      {feed.events.length ? (
        feed.events.map((e) => <ActivityRow key={e.id} e={e} compact onToggle={onFocus ? () => onFocus(e) : undefined} />)
      ) : (
        <div className="faint small">
          No file or command activity seen in the last 6 h
          {s?.coverage.transcript === 'unavailable' ? ': its conversation can\'t be read right now.' : s?.coverage.transcript === 'not-tracked' ? ': its transcript is not being read.' : '.'}
        </div>
      )}
      {s?.coverage.transcript === 'runtime-events' && s.coverage.detail ? <div className="faint tiny">{s.coverage.detail}</div> : null}
      {s?.coverage.transcript === 'partial' ? <div className="faint tiny">Observed from {s.coverage.partialFrom ? new Date(s.coverage.partialFrom).toLocaleString() : 'part way'}; earlier records were not read.</div> : null}
      <div className="act-session-actions">
        <button className="pj-link" onClick={() => openLiveActivity({ ...(where ? { projectId: where } : {}), session: sessionKey })} title="Command’s map with this agent’s observed activity">
          <LocateFixed size={11} /> Show on map
        </button>
        {onFocus && feed.events[0] ? (
          <button className="pj-link" onClick={() => onFocus(feed.events[0]!)} title="Scroll this conversation to its newest observed record">
            <MessageSquareText size={11} /> Newest record
          </button>
        ) : null}
      </div>
    </div>
  );
}

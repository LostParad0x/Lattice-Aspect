import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppWindow,
  ArrowDown,
  Bot,
  Check,
  ChevronUp,
  CircleStop,
  Copy,
  Cpu,
  ExternalLink,
  FileText,
  FolderGit2,
  Gem,
  Gauge,
  GitFork,
  SlidersHorizontal,
  GitPullRequestArrow,
  Globe,
  ListPlus,
  LocateFixed,
  MessageSquareShare,
  Network,
  Search,
  SendHorizontal,
  Sparkles,
  SquareTerminal,
  TerminalSquare,
  Wrench,
  X,
  Zap,
  MousePointer2,
} from 'lucide-react';
import type { AgentAppConversation, AgentEvent, AgentOptions, AgentOrigin, AgentPermission, AgentProvider, AgentProviderOptions, AgentSendMode, AgentSendOption, AgentState, AgentSummary, AgentTranscriptPage, AgentTurn } from '@shared/types';
import { codexPermissionsLabel, effortLabel, MODEL_NAME_RE, modelLabel } from '@shared/models';
import { CLAUDE_APP_LINK_RE, CODEX_APP_LINK_RE, isAppLink } from '@shared/app-links';
import { projectsOf } from '@shared/canvas';
import type { ActivityEvent } from '@shared/activity';
import { api, ApiError } from '../api';
import { useApp, useWs, type AgentFocus, type NewAgentDraft } from '../store';
import { Modal, relTime } from '../components/ui';
import { ReplyMarkdown } from '../components/ReplyMarkdown';
import { OutboxList } from '../orchestration/OutboxList';
import { openAt, SessionActivity } from '../activity/ActivityTrail';
import { stepRuns } from './steps';
import { appName, cliName, providerName } from './capability';
import { SESSION_STATE } from './states';
import { FileIssueButton } from '../issues/MessageIssue';
import { moduleOn } from '../modules';
import { useQueryVisibility } from '../queries/shared';
import { appendTail, pageAfterTrim, pollChain } from './observed-tail';

// ------------------------------------------------------------------ labels

const ORIGIN: Record<AgentOrigin, string> = {
  'agentic-os': 'Lattice Aspect',
  'claude-desktop': 'Claude desktop',
  'claude-cli': 'Terminal',
  'claude-headless': 'Headless',
  'claude-background': 'Background agent',
  'codex-desktop': 'Codex app',
  'codex-cli': 'Codex CLI',
  'codex-other': 'Codex',
  'antigravity-desktop': 'Antigravity app',
  'antigravity-cli': 'Antigravity CLI',
  'grok-cli': 'Grok CLI',
  'cursor-desktop': 'Cursor (removed)',
  unknown: 'Unknown origin',
};
/** One word per state, the same everywhere (agents/states.ts). */
export const STATE: Record<AgentState, string> = SESSION_STATE;
const STATE_SOURCE: Record<AgentSummary['stateSource'], string> = {
  'agentic-os': 'a reply started here is running',
  'claude-cli': 'reported by claude agents',
  transcript: 'a reply is still open in its conversation',
  'file-activity': 'judged from transcript activity',
};
const providerLabel = providerName;

/** Where a conversation continues: the provider's app when its index lists it, Agentic OS for sessions started here. */
export function homeLabel(a: AgentSummary): string | undefined {
  if (a.app) return a.app.current ? `Lives in the ${appName(a.provider)}` : `Earlier part of a ${appName(a.provider)} conversation`;
  return a.origin === 'agentic-os' ? 'Lives in Lattice Aspect' : undefined;
}

/** The short form for list rows and cards (the Canvas's too); other sessions show where they started. */
export function homeShort(a: Pick<AgentSummary, 'app' | 'origin' | 'provider'>): string {
  return a.app ? appName(a.provider) : ORIGIN[a.origin];
}

/**
 * The app's own link to a conversation it owns. A plain link: the browser opens the app only after a click, and may ask
 * first. Rendered only for the one link shape that provider's app uses.
 */
function AppLink({ app, provider, className }: { app: AgentAppConversation; provider: AgentProvider; className: string }) {
  if (!(provider === 'claude' ? CLAUDE_APP_LINK_RE : CODEX_APP_LINK_RE).test(app.link)) return null;
  return (
    <a className={className} href={app.link} title={`Opens ${app.title ? `“${app.title}”` : 'the conversation'} in the ${appName(provider)}${app.archived ? ', where it is archived' : ''}. Your browser may ask before it opens the app.`}>
      <AppWindow size={13} aria-hidden /> Continue in {appName(provider)}
    </a>
  );
}

/** Opens the app's link from a script, as clicking it would; it runs only right after the user's own click or key. */
function openAppLink(link: string): void {
  if (!isAppLink(link)) return;
  const a = document.createElement('a');
  a.href = link;
  a.hidden = true;
  document.body.append(a);
  a.click();
  a.remove();
}
/** The model flag each CLI takes; the observed-session tuning dialog serves only the runtimes AgentOptions lists. */
const MODEL_FLAG: Partial<Record<AgentProvider, string>> = { claude: '--model', codex: '-m' };
const permissionLabel = (p: AgentPermission, provider: AgentProvider) => (p === 'read-only' ? 'Read-only' : p === 'edits' ? (provider === 'claude' ? 'Edit files' : 'Workspace write') : 'Auto (Claude decides)');
const MODE_VERB: Record<AgentSendMode, string> = { continue: 'Send', fork: 'Fork and send', queue: 'Queue' };
/** A Claude "queue" is a relayed message into the live session; Codex queues into its thread. */
const verbFor = (mode: AgentSendMode, provider: AgentProvider) => (mode === 'queue' && provider === 'claude' ? 'Send' : MODE_VERB[mode]);
const kindLabel = (t: AgentTurn) => `${t.kind === 'queue' && t.provider === 'claude' ? 'relay' : t.kind}${t.provenance === 'handoff' ? ' · handoff' : t.provenance === 'reviewed-agent' ? ' · approved agent message' : ''}`;

// ------------------------------------------------------------------ model and reasoning

/** A model and reasoning level for the next turn; an absent field means the provider's own default. */
type Tuning = { model?: string; effort?: string };
const TUNING_KEY = 'aos.agents.tuning';
const OTHER_MODEL = '__other__';

/** Choices the user made, per session key ("claude:<id>") or per provider for new agents ("new:claude"). */
function loadTuning(key: string): Tuning | undefined {
  try {
    const t = (JSON.parse(localStorage.getItem(TUNING_KEY) ?? '{}') as Record<string, Tuning>)[key];
    return t ? { model: t.model || undefined, effort: t.effort || undefined } : undefined;
  } catch {
    return undefined;
  }
}

function saveTuning(key: string, t: Tuning): void {
  try {
    const all = JSON.parse(localStorage.getItem(TUNING_KEY) ?? '{}') as Record<string, Tuning & { at?: number }>;
    all[key] = { model: t.model, effort: t.effort, at: Date.now() };
    const newest = Object.entries(all)
      .sort((a, b) => (b[1].at ?? 0) - (a[1].at ?? 0))
      .slice(0, 300);
    localStorage.setItem(TUNING_KEY, JSON.stringify(Object.fromEntries(newest)));
  } catch {
    // storage unavailable: the choice lasts until the page reloads
  }
}

/** A turn that created a session (new or fork) hands the model choice it ran with to that session's composer. */
function adoptTurnTuning(t: AgentTurn): void {
  if (!t.sessionId || (!t.model && !t.effort)) return;
  const key = `${t.provider}:${t.sessionId}`;
  if (!loadTuning(key)) saveTuning(key, { model: t.model, effort: t.effort });
}

/** What a session last ran with, from its transcript, so continuing it does not silently switch models. */
function sessionTuning(a: { model?: string; effort?: string }): Tuning {
  return { model: a.model && MODEL_NAME_RE.test(a.model) ? a.model : undefined, effort: a.effort || undefined };
}

/** Drops anything the provider would reject, so a stale remembered choice falls back to the default. */
function cleanTuning(t: Tuning, o: AgentProviderOptions | undefined): Tuning {
  return {
    model: t.model && MODEL_NAME_RE.test(t.model) ? t.model : undefined,
    effort: t.effort && (!o || o.efforts.includes(t.effort)) ? t.effort : undefined,
  };
}

function modelName(id: string, options?: AgentOptions): string {
  return options?.claude.models.find((m) => m.id === id)?.label ?? options?.codex.models.find((m) => m.id === id)?.label ?? modelLabel(id);
}

function tuningText(t: Tuning, options?: AgentOptions): string {
  return [t.model && modelName(t.model, options), t.effort && effortLabel(t.effort)].filter(Boolean).join(' · ');
}

let optionsCache: { at: number; promise: Promise<AgentOptions> } | undefined;

/** The model and reasoning choices the server offers, fetched once and shared for five minutes. */
function useAgentOptions(): AgentOptions | undefined {
  const [options, setOptions] = useState<AgentOptions>();
  useEffect(() => {
    let alive = true;
    if (!optionsCache || Date.now() - optionsCache.at > 5 * 60 * 1000) {
      const entry = { at: Date.now(), promise: api.agentOptions() };
      optionsCache = entry;
      entry.promise.catch(() => {
        if (optionsCache === entry) optionsCache = undefined;
      });
    }
    optionsCache.promise.then((o) => alive && setOptions(o)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  return options;
}

function TuningPicker({ provider, value, onChange, options, session, disabledReason }: { provider: AgentProvider; value: Tuning; onChange: (t: Tuning) => void; options?: AgentOptions; session?: Tuning; disabledReason?: string }) {
  const ask = useApp((s) => s.ask);
  const toast = useApp((s) => s.toast);
  const o = options?.[provider];
  const groups = useMemo(() => {
    const models = o?.models ?? [];
    const known = new Set(models.map((m) => m.id));
    const fromSession = session?.model && !known.has(session.model) ? [session.model] : [];
    const custom = value.model && !known.has(value.model) && value.model !== session?.model ? [value.model] : [];
    return [
      { label: 'Latest', items: models.filter((m) => m.source === 'alias') },
      { label: 'Your config', items: models.filter((m) => m.source === 'config') },
      { label: 'Used in your conversations', items: models.filter((m) => m.source === 'seen') },
      { label: 'This session', items: fromSession.map((id) => ({ id, label: modelLabel(id) })) },
      { label: 'Custom', items: custom.map((id) => ({ id, label: id })) },
    ].filter((g) => g.items.length > 0);
  }, [o, session?.model, value.model]);
  const effort = value.effort && o && !o.efforts.includes(value.effort) ? undefined : value.effort;
  const hint =
    disabledReason ??
    [session && (session.model || session.effort) ? `This conversation last ran with ${tuningText(session, options)}.` : '', o ? `Passed to the CLI as ${o.how}.` : ''].filter(Boolean).join(' ');

  const pickModel = async (v: string) => {
    if (v !== OTHER_MODEL) {
      onChange({ ...value, model: v || undefined });
      return;
    }
    const r = await ask({
      title: `Use another ${providerLabel(provider)} model`,
      message: `Type a model name the ${cliName(provider)} CLI accepts. It is passed as ${MODEL_FLAG[provider] ?? 'its model option'} and changes nothing else.`,
      confirmLabel: 'Use model',
      input: { label: 'Model name', placeholder: provider === 'claude' ? 'claude-opus-5-5' : (o?.defaultModel ?? 'gpt-6-astra'), initial: value.model ?? '', required: true },
    });
    const id = r.ok ? r.value?.trim() : undefined;
    if (!id) return;
    if (!MODEL_NAME_RE.test(id)) {
      toast('A model name is one word of letters, digits, dots, dashes or colons.', 'danger');
      return;
    }
    onChange({ ...value, model: id });
  };

  return (
    <>
      <label className={`ag-tune${value.model ? ' set' : ''}`} title={hint}>
        <Cpu size={12} aria-hidden />
        <select className="select" value={value.model ?? ''} disabled={!!disabledReason} onChange={(e) => void pickModel(e.target.value)} aria-label="Model">
          <option value="">{o?.defaultModel ? `Default · ${modelName(o.defaultModel, options)}` : 'Default model'}</option>
          {groups.map((g) => (
            <optgroup key={g.label} label={g.label}>
              {g.items.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </optgroup>
          ))}
          <option value={OTHER_MODEL}>Other model…</option>
        </select>
      </label>
      <label className={`ag-tune${effort ? ' set' : ''}`} title={hint}>
        <Gauge size={12} aria-hidden />
        <select className="select" value={effort ?? ''} disabled={!!disabledReason} onChange={(e) => onChange({ ...value, effort: e.target.value || undefined })} aria-label="Reasoning level">
          <option value="">{o?.defaultEffort ? `Default · ${effortLabel(o.defaultEffort)}` : 'Default reasoning'}</option>
          {(o?.efforts ?? (effort ? [effort] : [])).map((e) => (
            <option key={e} value={e}>
              {effortLabel(e)}
            </option>
          ))}
        </select>
      </label>
    </>
  );
}

export function ProviderMark({ p, size = 14 }: { p: AgentProvider; size?: number }) {
  return (
    <span className={`ag-mark p-${p}`} role="img" aria-label={providerLabel(p)} title={providerLabel(p)}>
      {p === 'claude' ? <Sparkles size={size} /> : p === 'antigravity' ? <Gem size={size} /> : p === 'grok' ? <Zap size={size} /> : p === 'cursor' ? <MousePointer2 size={size} /> : p === 'local' ? <Cpu size={size} /> : <TerminalSquare size={size} />}
    </span>
  );
}

export function StateDot({ s }: { s: AgentState }) {
  return <i className={`ag-dot s-${s}`} aria-hidden />;
}

function errText(e: unknown): string {
  return e instanceof ApiError ? e.message : (e as Error)?.message ?? String(e);
}

/** The projects a session is shown under, by name: its observed one first, then "+N" for those associated by hand. */
export function projectLabel(a: AgentSummary, byId: Map<string, { name: string }>): string | undefined {
  const names = projectsOf(a).map((id) => byId.get(id)?.name).filter((n): n is string => !!n);
  return names.length ? `${names[0]}${names.length > 1 ? ` +${names.length - 1}` : ""}` : undefined;
}

// ------------------------------------------------------------------ conversation

type Item = { kind: 'event'; e: AgentEvent } | { kind: 'tool'; id: string; call?: AgentEvent; result?: AgentEvent; sidechain?: boolean };

function buildItems(events: AgentEvent[], showSide: boolean): Item[] {
  const items: Item[] = [];
  const byCall = new Map<string, Extract<Item, { kind: 'tool' }>>();
  for (const e of events) {
    if (e.sidechain && !showSide) continue;
    if (e.kind === 'tool_call') {
      const it: Extract<Item, { kind: 'tool' }> = { kind: 'tool', id: e.id, call: e, sidechain: e.sidechain };
      if (e.tool?.callId) byCall.set(e.tool.callId, it);
      items.push(it);
    } else if (e.kind === 'tool_result') {
      const it = e.tool?.callId ? byCall.get(e.tool.callId) : undefined;
      if (it && !it.result) it.result = e;
      else items.push({ kind: 'tool', id: e.id, result: e, sidechain: e.sidechain });
    } else items.push({ kind: 'event', e });
  }
  return items;
}

function toolIcon(name: string) {
  const n = name.toLowerCase();
  if (/bash|shell|exec|powershell|command|terminal/.test(n)) return <SquareTerminal size={13} />;
  if (/read|write|edit|file|notebook/.test(n)) return <FileText size={13} />;
  if (/grep|glob|search|find/.test(n)) return <Search size={13} />;
  if (/web|fetch|url|browser/.test(n)) return <Globe size={13} />;
  return <Wrench size={13} />;
}

/** Where each conversation was scrolled, so switching agents, scopes or views comes back to the same place. */
const scrollMemory = new Map<string, { stick: boolean; top: number }>();

/** The newest Live Activity request to open a conversation at a record that has been applied (the store's seq), so a remount does not jump again. */
let handledFocusSeq = 0;
const sameKey = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const matchesFocus = (f: Pick<AgentFocus, 'eventId' | 'callId'>) => (e: AgentEvent) => (!!f.callId && e.tool?.callId === f.callId) || (!!f.eventId && e.id === f.eventId);

/**
 * One agent's conversation: transcript, tool activity, composer, details. Shared by the Conversation panel and the
 * Canvas's docked desk (canvas/CanvasView.tsx), so there is one messaging implementation. A new or forked session is
 * followed through onSelect. (The previous interface's Agents view, its other host, was removed on 2026-11-10.)
 */
export function Conversation({ agent, onChanged, docked, onClose, onSelect, simple, visible = true }: { agent: AgentSummary; onChanged: () => void; docked?: boolean; onClose?: () => void; simple?: boolean; onSelect: (key: string) => void; visible?: boolean }) {
  // whether its pollers run (2026-11-20): the panel's own visibility and its window's (DockHost's QueryVisibility, which a
  // Canvas desk inherits from the Canvas panel), else the page's
  const shown = useQueryVisibility(visible);
  const [showDetails, setShowDetails] = useState(false);
  // simple composer (the spatial workspace): forking is a deliberate choice made up top, not a mode of the message box
  const [forking, setForking] = useState(false);
  const ws = useWs();
  const selectAgent = onSelect;
  const openCanvas = useApp((s) => s.openCanvas);
  const setModal = useApp((s) => s.setModal);
  const orchOn = useApp((s) => !!s.orch?.enabled);
  const toast = useApp((s) => s.toast);
  const run = useApp((s) => s.run);
  const options = useAgentOptions();
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [page, setPage] = useState<{ start: number; end: number; hasEarlier: boolean; meta: AgentTranscriptPage['meta'] } | undefined>();
  const [err, setErr] = useState<string | undefined>();
  const [showSide, setShowSide] = useState(false);
  const [detail, setDetail] = useState<{ agent: AgentSummary; turns: AgentTurn[] } | undefined>();
  const [localTurn, setLocalTurn] = useState<AgentTurn | undefined>();
  const [unseen, setUnseen] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const endRef = useRef(0);
  const pending = agent.sessionId.startsWith('turn_');
  const live = detail?.agent ?? agent;
  const turn = localTurn?.state === 'running' ? localTurn : live.turn;
  const working = live.state === 'working' || !!turn;
  // Live Activity can open the conversation at one record (nothing is sent). A window around an older record has later
  // records not loaded: the live tail waits until "Back to the latest", so it never streams the whole history in.
  const focus = useApp((s) => (s.agentFocus && sameKey(s.agentFocus.key, agent.key) ? s.agentFocus : undefined));
  const focusEvent = useApp((s) => s.focusEvent);
  const [atRecord, setAtRecord] = useState<{ later: boolean; missed?: boolean } | undefined>();
  const [revealTick, setRevealTick] = useState(0);
  const revealRef = useRef<AgentFocus | undefined>(undefined);
  const olderWindow = useRef(false);
  const eventsRef = useRef(events);
  eventsRef.current = events;
  olderWindow.current = !!atRecord?.later;

  // first page: the latest records, or the window around the record Live Activity asked to open at
  useEffect(() => {
    let alive = true;
    if (pending) return;
    const f = useApp.getState().agentFocus;
    const want = f && f.seq > handledFocusSeq && sameKey(f.key, agent.key) ? f : undefined;
    api
      .agentTranscript(agent.provider, agent.sessionId, want?.offset !== undefined ? { around: want.offset } : undefined)
      .then((p) => {
        if (!alive) return;
        setEvents(p.events);
        setPage({ start: p.start, end: p.end, hasEarlier: p.hasEarlier, meta: p.meta });
        endRef.current = p.end;
        stick.current = true;
        if (want) {
          handledFocusSeq = want.seq;
          stick.current = false;
          revealRef.current = want;
          setAtRecord({ later: want.offset !== undefined && p.end < p.size });
          return;
        }
        const saved = scrollMemory.get(agent.key);
        if (saved && !saved.stick) {
          stick.current = false;
          requestAnimationFrame(() => scroller.current?.scrollTo({ top: saved.top }));
        } else requestAnimationFrame(() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight }));
      })
      .catch((e) => alive && setErr(errText(e)));
    return () => {
      alive = false;
    };
  }, [agent.provider, agent.sessionId, agent.key, pending]);

  // remember where this conversation was scrolled when it closes (a window around an older record is not where it was)
  useEffect(() => {
    const el = scroller.current;
    const key = agent.key;
    return () => {
      if (el && !olderWindow.current) scrollMemory.set(key, { stick: stick.current, top: el.scrollTop });
    };
  }, [agent.key]);

  // a request while this conversation is already open: scroll to the record, or load the window around it
  const hasPage = !!page;
  const focusSeq = focus?.seq;
  useEffect(() => {
    const f = useApp.getState().agentFocus;
    if (!hasPage || !f || f.seq !== focusSeq || f.seq <= handledFocusSeq || !sameKey(f.key, agent.key)) return;
    handledFocusSeq = f.seq;
    stick.current = false;
    setUnseen(0);
    if (f.offset === undefined || eventsRef.current.some(matchesFocus(f))) {
      revealRef.current = f;
      setAtRecord((a) => ({ later: a?.later ?? false }));
      setRevealTick((t) => t + 1);
      return;
    }
    let alive = true;
    api
      .agentTranscript(agent.provider, agent.sessionId, { around: f.offset })
      .then((p) => {
        if (!alive) return;
        setEvents(p.events);
        setPage({ start: p.start, end: p.end, hasEarlier: p.hasEarlier, meta: p.meta });
        endRef.current = p.end;
        revealRef.current = f;
        setAtRecord({ later: p.end < p.size });
      })
      .catch((e) => alive && toast(errText(e), 'danger'));
    return () => {
      alive = false;
    };
  }, [focusSeq, hasPage, agent.key, agent.provider, agent.sessionId, toast]);

  // live tail: quick while something is running, slower otherwise; paused on a window around an older record. Asked only
  // while the panel and its window are shown (2026-11-20: every panel is rendered, so a tab behind another polled too), one
  // ask at a time (pollChain), and once at once when it comes back into view. While the reader is at the end the held
  // records are trimmed to the managed conversations' cap; Load earlier brings back what was trimmed (observed-tail.ts).
  const paused = !!atRecord?.later;
  const tailWasHidden = useRef(false);
  useEffect(() => {
    if (!shown) tailWasHidden.current = true;
    if (pending || !hasPage || paused || !shown) return;
    let alive = true;
    const every = () => (working ? 1200 : 5000);
    const first = tailWasHidden.current ? 0 : every();
    tailWasHidden.current = false;
    const stop = pollChain(async () => {
      const p = await api.agentTranscript(agent.provider, agent.sessionId, { after: endRef.current });
      if (!alive) return;
      endRef.current = p.end;
      // the events' updater runs before the page's (hook order), so the page learns what the trim kept
      let kept: AgentEvent[] | undefined;
      setEvents((prev) => {
        const next = appendTail(prev, p.events, stick.current);
        if (next === prev) return prev;
        const seen = new Set(prev.map((e) => e.id));
        const fresh = p.events.filter((e) => !seen.has(e.id)).length;
        if (fresh && !stick.current) setUnseen((n) => n + fresh);
        if (next.length < prev.length + fresh) kept = next;
        return next;
      });
      setPage((pg) => (pg ? pageAfterTrim({ ...pg, end: p.end, meta: p.meta }, kept ?? [], !!kept) : pg));
    }, every, first);
    return () => {
      alive = false;
      stop();
    };
  }, [agent.provider, agent.sessionId, pending, hasPage, working, paused, shown]);

  // details and Agentic OS turn history: read on opening, after a turn, and on the same visibility rule as the tail
  const detailBusy = useRef(false);
  const loadDetail = useCallback(() => {
    detailBusy.current = true;
    return api
      .agent(agent.provider, agent.sessionId)
      .then(setDetail)
      .catch(() => undefined)
      .finally(() => {
        detailBusy.current = false;
      });
  }, [agent.provider, agent.sessionId]);
  useEffect(() => {
    if (!shown) return;
    void loadDetail();
    // a poll whose turn comes while another read is still out skips it instead of stacking a second
    return pollChain(() => (detailBusy.current ? Promise.resolve() : loadDetail()), () => (working ? 2500 : 10000));
  }, [loadDetail, working, shown]);

  // a turn we started: follow it until it ends; a new or forked session hands over to its real id. Followed while shown;
  // brought forward again, it is asked within a second
  useEffect(() => {
    if (!localTurn || localTurn.state !== 'running' || !shown) return;
    let alive = true;
    const stop = pollChain(async () => {
      const latest = await api.agentTurn(localTurn.id);
      if (!alive) return;
      setLocalTurn(latest);
      if (latest.sessionId && (latest.kind === 'fork' || latest.kind === 'new') && latest.sessionId !== agent.sessionId) {
        adoptTurnTuning(latest);
        selectAgent(`${latest.provider}:${latest.sessionId}`);
        onChanged();
      }
      if (latest.state !== 'running') {
        onChanged();
        void loadDetail();
        if (latest.state === 'failed') toast(`${providerLabel(latest.provider)} turn failed: ${latest.error ?? 'no detail'}`, 'danger');
      }
    }, () => 1000);
    return () => {
      alive = false;
      stop();
    };
  }, [localTurn, agent.sessionId, selectAgent, onChanged, loadDetail, toast, shown]);

  // a pending new agent: wait for the provider to report its session (while shown, as above)
  useEffect(() => {
    if (!pending || !agent.turn || !shown) return;
    const id = agent.turn.id;
    let alive = true;
    const stop = pollChain(async () => {
      const latest = await api.agentTurn(id);
      if (!alive) return;
      if (latest.sessionId) {
        adoptTurnTuning(latest);
        selectAgent(`${latest.provider}:${latest.sessionId}`);
        onChanged();
      } else if (latest.state !== 'running') {
        setErr(latest.error ?? 'The agent ended before its conversation was ready.');
      }
    }, () => 900);
    return () => {
      alive = false;
      stop();
    };
  }, [pending, agent.turn, selectAgent, onChanged, shown]);

  // the newest record, not the count: once the held records are at the cap, a new one leaves the count as it was
  const lastId = events.at(-1)?.id;
  useEffect(() => {
    if (stick.current) requestAnimationFrame(() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' }));
  }, [events.length, lastId]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
    if (stick.current) setUnseen(0);
  };

  const loadEarlier = async () => {
    if (!page) return;
    const el = scroller.current;
    const before = el ? el.scrollHeight - el.scrollTop : 0;
    try {
      const p = await api.agentTranscript(agent.provider, agent.sessionId, { before: page.start });
      setEvents((prev) => {
        const seen = new Set(prev.map((e) => e.id));
        return [...p.events.filter((e) => !seen.has(e.id)), ...prev];
      });
      setPage((pg) => (pg ? { ...pg, start: p.start, hasEarlier: p.hasEarlier } : pg));
      requestAnimationFrame(() => {
        if (el) el.scrollTop = el.scrollHeight - before;
      });
    } catch (e) {
      toast(errText(e), 'danger');
    }
  };

  const items = useMemo(() => buildItems(events, showSide), [events, showSide]);
  const sideCount = useMemo(() => events.filter((e) => e.sidechain).length, [events]);

  // bring the record Live Activity asked for into view once it is rendered: open its tool item and mark it briefly
  useEffect(() => {
    const f = revealRef.current;
    if (!f) return;
    if (!showSide && events.find(matchesFocus(f))?.sidechain) {
      setShowSide(true);
      return;
    }
    revealRef.current = undefined;
    const root = scroller.current;
    const q = (sel: string) => root?.querySelector<HTMLElement>(sel) ?? null;
    const el = (f.callId ? q(`[data-call="${CSS.escape(f.callId)}"]`) : null) ?? (f.eventId ? (q(`[data-ev="${CSS.escape(f.eventId)}"]`) ?? q(`[data-res="${CSS.escape(f.eventId)}"]`)) : null);
    if (!el) {
      setAtRecord((a) => ({ later: a?.later ?? false, missed: true }));
      return;
    }
    if (el instanceof HTMLDetailsElement) el.open = true;
    requestAnimationFrame(() => el.scrollIntoView({ block: 'center' }));
    el.classList.add('ag-focus');
    const t = window.setTimeout(() => el.classList.remove('ag-focus'), 2600);
    return () => window.clearTimeout(t);
  }, [items, events, showSide, revealTick]);

  const backToLatest = async () => {
    try {
      const p = await api.agentTranscript(agent.provider, agent.sessionId);
      setEvents(p.events);
      setPage({ start: p.start, end: p.end, hasEarlier: p.hasEarlier, meta: p.meta });
      endRef.current = p.end;
      setAtRecord(undefined);
      setUnseen(0);
      stick.current = true;
      requestAnimationFrame(() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight }));
    } catch (e) {
      toast(errText(e), 'danger');
    }
  };

  const loadLater = async () => {
    try {
      const p = await api.agentTranscript(agent.provider, agent.sessionId, { after: endRef.current });
      endRef.current = p.end;
      setEvents((prev) => {
        const seen = new Set(prev.map((e) => e.id));
        return [...prev, ...p.events.filter((e) => !seen.has(e.id))];
      });
      setPage((pg) => (pg ? { ...pg, end: p.end, meta: p.meta } : pg));
      if (p.end >= p.size) setAtRecord((a) => (a ? { ...a, later: false } : a));
    } catch (e) {
      toast(errText(e), 'danger');
    }
  };

  // the conversation's own activity, from Details: a sub-agent's record opens where its parent launched it
  const focusActivity = (e: ActivityEvent) => {
    if (!e.source.subagent) return focusEvent(agent.key, openAt(e));
    api
      .activityEvent(e.id)
      .then((ev) => focusEvent(agent.key, openAt(e, ev)))
      .catch((x) => toast(errText(x), 'danger'));
  };
  const title = page?.meta.title ?? live.title;
  const ranWith = sessionTuning({ model: page?.meta.model ?? live.model, effort: page?.meta.effort ?? live.effort });
  const project = live.projectId ? ws?.projects.find((p) => p.id === live.projectId) : undefined;

  return (
    <div className={`ag-convo ${docked ? 'docked' : ''} ${docked && showDetails ? 'show-details' : ''}`}>
      <header className="ag-convo-head">
        <ProviderMark p={live.provider} size={16} />
        <div className="ag-convo-title">
          <h1 title={title}>{title}</h1>
          <div className="ag-convo-sub">
            <span className={`ag-state s-${live.state}`}>
              <StateDot s={live.state} /> {STATE[live.state]}
            </span>
            {homeLabel(live) ? (
              <span className={`ag-home ${live.app ? 'h-app' : 'h-aos'}`} title={live.app ? `The ${appName(live.provider)} lists this conversation as ${live.app.sessionId}. Continue it there.` : 'Started from Lattice Aspect. It continues here.'}>
                {homeLabel(live)}
                {live.app?.archived ? <i>archived</i> : null}
              </span>
            ) : (
              <span>{ORIGIN[live.origin]}</span>
            )}
            {ranWith.model || ranWith.effort ? (
              <span className="ag-ran-with" title={`Last ran with ${[ranWith.model, ranWith.effort].filter(Boolean).join(', ')} (from the transcript)`}>
                <Cpu size={11} aria-hidden /> {tuningText(ranWith, options)}
              </span>
            ) : null}
            {(page?.meta.costUsd ?? live.costUsd) !== undefined ? <span>${(page?.meta.costUsd ?? live.costUsd)!.toFixed(2)}</span> : null}
            {project ? <span>{project.name}</span> : live.cwd ? <span className="mono">{live.cwd}</span> : null}
          </div>
        </div>
        <span className="grow" />
        {orchOn && !pending ? (
          <button className="btn sm ghost" onClick={() => setModal({ kind: 'handoff', projectId: live.projectId, sourceKey: live.key, mode: 'review' })} title="Ask another conversation to review this one's work. To pass the work on instead, switch to Handoff in the dialog">
            <GitPullRequestArrow size={13} /> Request a review…
          </button>
        ) : null}
        {!docked && !pending && moduleOn('canvas') ? (
          <button className="btn sm ghost" onClick={() => openCanvas(live.projectId ? `project:${live.projectId}` : 'all', `agent:${live.key.toLowerCase()}`)} title="Show this conversation on the Canvas (adds its card if needed)">
            <Network size={13} /> Canvas
          </button>
        ) : null}
        {simple && live.send.some((o) => o.mode === 'fork') ? (
          <button className="btn sm ghost" aria-pressed={forking} onClick={() => setForking((v) => !v)} title="Copy into a new Claude conversation that starts from this one's history. The original stays as it is">
            <GitFork size={13} /> Fork
          </button>
        ) : null}
        {live.app ? <AppLink app={live.app} provider={live.provider} className="btn sm ag-applink" /> : null}
        {turn ? (
          <button className="btn sm danger" onClick={() => void run('Stop requested', () => api.agentStop(turn.id)).then(() => (onChanged(), loadDetail()))} title="Stop the reply started here">
            <CircleStop size={13} /> Stop
          </button>
        ) : null}
        {live.canOpenTerminal ? (
          <button className="btn sm ghost" onClick={() => void run('Opened in Windows Terminal', () => api.agentTerminal(live.provider, live.sessionId))} title={`Open interactively: ${live.terminalCommand}`}>
            <ExternalLink size={13} /> Terminal
          </button>
        ) : null}
        {docked ? (
          <button className="btn sm ghost" aria-pressed={showDetails} onClick={() => setShowDetails((v) => !v)} title="Conversation details, handoffs and replies">
            Details
          </button>
        ) : null}
        {docked ? null : (
          <button className="btn sm ghost icon" aria-label="Close the conversation" onClick={() => onClose?.()}>
            <X size={14} />
          </button>
        )}
      </header>

      <div className="ag-scroll" ref={scroller} onScroll={onScroll}>
        {atRecord ? (
          <div className={`ag-at ${atRecord.missed ? 'missed' : ''}`} role="status">
            <LocateFixed size={12} aria-hidden />
            <span>
              {atRecord.missed ? 'The record Live Activity pointed to is not in this part of the conversation.' : 'Opened at a record from Live Activity.'}
              {atRecord.later ? ' Later messages are not loaded.' : ''}
            </span>
            <span className="grow" />
            {atRecord.later ? (
              <button className="btn sm ghost" onClick={() => void backToLatest()}>
                <ArrowDown size={12} /> Back to the latest
              </button>
            ) : (
              <button className="btn sm ghost icon" aria-label="Dismiss" onClick={() => setAtRecord(undefined)}>
                <X size={12} />
              </button>
            )}
          </div>
        ) : null}
        {pending ? <div className="ag-starting pulse">Starting {providerLabel(agent.provider)}… the conversation appears as soon as it's ready.</div> : null}
        {err ? <div className="ag-empty err">{err}</div> : null}
        {page?.hasEarlier ? (
          <button className="ag-earlier" onClick={() => void loadEarlier()}>
            <ChevronUp size={13} /> Load earlier
          </button>
        ) : null}
        {sideCount ? (
          <button className="ag-side-toggle" onClick={() => setShowSide((v) => !v)}>
            {showSide ? 'Hide' : 'Show'} sub-agent activity ({sideCount})
          </button>
        ) : null}
        {/* a run of tool calls is one step card (2026-10-30, the workspace frame); each call still opens on its own */}
        {stepRuns(items).map((g) => (Array.isArray(g) ? <div key={`steps:${g[0]!.kind === 'tool' ? g[0]!.id : g[0]!.e.id}`} className="ag-steps">{g.map((it) => (it.kind === 'tool' ? <ToolItem key={it.id} it={it} running={working} /> : null))}</div> : g.kind === 'tool' ? <ToolItem key={g.id} it={g} running={working} /> : <EventItem key={g.e.id} e={g.e} provider={live.provider} session={live} />))}
        {atRecord?.later ? (
          <button className="ag-earlier" onClick={() => void loadLater()}>
            <ArrowDown size={13} /> Load later
          </button>
        ) : null}
        {turn ? (
          <div className="ag-working">
            <span className="ag-spinner" aria-hidden /> {providerLabel(live.provider)} is working
            <Elapsed since={turn.startedAt} />
          </div>
        ) : null}
        {!pending && page && !items.length && !err ? <div className="ag-empty">This conversation has no messages that can be shown yet.</div> : null}
      </div>
      {unseen > 0 ? (
        <button
          className="ag-unseen"
          onClick={() => {
            stick.current = true;
            setUnseen(0);
            scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' });
          }}
        >
          <ArrowDown size={12} /> {unseen} new
        </button>
      ) : null}

      <Composer agent={live} running={!!turn} options={options} ranWith={ranWith} onSent={(t) => (setLocalTurn(t), (stick.current = true), onChanged())} simple={simple} forking={forking} onForkDone={() => setForking(false)} />

      <Details agent={live} turns={detail?.turns ?? []} options={options} onFocusActivity={focusActivity} />
    </div>
  );
}

function Elapsed({ since }: { since: string }) {
  const [, setT] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => setT((x) => x + 1), 1000);
    return () => window.clearInterval(t);
  }, []);
  const s = Math.max(0, Math.round((Date.now() - new Date(since).getTime()) / 1000));
  return <span className="ag-elapsed">{Math.floor(s / 60)}:{String(s % 60).padStart(2, '0')}</span>;
}

function EventItem({ e, provider, session }: { e: AgentEvent; provider: AgentProvider; session?: Pick<AgentSummary, 'sessionId' | 'projectId' | 'title'> }) {
  const time = e.at ? new Date(e.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '';
  if (e.kind === 'status') {
    return (
      <div className={`ag-status ${e.sidechain ? 'side' : ''}`} data-ev={e.id}>
        <span>{e.text}</span>
        {time ? <time>{time}</time> : null}
      </div>
    );
  }
  if (e.kind === 'thinking') {
    return (
      <details className={`ag-think ${e.sidechain ? 'side' : ''}`} data-ev={e.id}>
        <summary>Thinking</summary>
        <div>{e.text}</div>
      </details>
    );
  }
  if (e.kind === 'error') return <div className={`ag-msg error ${e.sidechain ? 'side' : ''}`} data-ev={e.id}>{e.text}</div>;
  const who = e.role === 'user' ? (e.handoff ? 'Handoff · sent by the app (not your words)' : e.relayed ? 'You · sent from the app' : e.from ? `From ${e.from}` : 'You') : e.role === 'assistant' ? providerLabel(provider) : 'Agents';
  return (
    <div className={`ag-msg r-${e.role} ${e.sidechain ? 'side' : ''}`} data-ev={e.id}>
      <div className="ag-who">
        {who}
        {e.sidechain ? <i>sub-agent</i> : null}
        {time ? <time>{time}</time> : null}
        {/* G1: a session the app only observes can be the source of an issue too, by its provider, session and event */}
        {session && (provider === 'claude' || provider === 'codex') && e.kind === 'text' && (e.role === 'user' || e.role === 'assistant') && e.text ? <FileIssueButton message={{ conversationKind: 'observed', conversationId: session.sessionId, seq: 0, provider, event: e.id, label: session.title || 'an observed session', who, text: e.text, ...(session.projectId ? { projectId: session.projectId } : {}) }} /> : null}
      </div>
      <div className="ag-body">{e.role === 'assistant' ? <ReplyMarkdown text={e.text ?? ''} /> : <div className="ag-plain">{e.text}</div>}</div>
      {e.truncated ? <div className="ag-trunc">Shortened here. The full text is in the conversation.</div> : null}
    </div>
  );
}


function ToolItem({ it, running }: { it: Extract<Item, { kind: 'tool' }>; running: boolean }) {
  const name = it.call?.tool?.name || 'Tool result';
  const status = it.result ? (it.result.isError ? 'err' : 'ok') : running ? 'run' : 'none';
  return (
    <details className={`ag-tool st-${status} ${it.sidechain ? 'side' : ''}`} data-ev={it.call?.id ?? it.id} data-res={it.result?.id} data-call={it.call?.tool?.callId ?? it.result?.tool?.callId}>
      <summary>
        <span className="ag-tool-icon">{toolIcon(name)}</span>
        <b>{name}</b>
        <span className="ag-tool-sum">{it.call?.tool?.summary ?? it.result?.text?.split('\n')[0]}</span>
        <span className={`ag-tool-st st-${status}`} aria-label={status === 'ok' ? 'succeeded' : status === 'err' ? 'failed' : status === 'run' ? 'running' : 'no result recorded'}>
          {status === 'ok' ? <Check size={12} /> : status === 'err' ? <X size={12} /> : status === 'run' ? <span className="ag-spinner sm" /> : null}
        </span>
      </summary>
      {it.call?.tool?.summary ? <pre className="ag-tool-in">{it.call.tool.summary}</pre> : null}
      {it.result ? <pre className={`ag-tool-out ${it.result.isError ? 'err' : ''}`}>{it.result.text}</pre> : <div className="ag-tool-none">{running ? 'Waiting for the result…' : 'No result recorded.'}</div>}
    </details>
  );
}

// ------------------------------------------------------------------ composer

function Composer({ agent, running, onSent, options, ranWith, simple, forking, onForkDone }: { agent: AgentSummary; running: boolean; onSent: (t: AgentTurn) => void; options?: AgentOptions; ranWith: Tuning; simple?: boolean; forking?: boolean; onForkDone?: () => void }) {
  const ask = useApp((s) => s.ask);
  const toast = useApp((s) => s.toast);
  // the typed message is kept per session in the store, so it survives switching agents, scopes and views
  const text = useApp((s) => s.drafts[agent.key] ?? '');
  const setDraft = useApp((s) => s.setDraft);
  const setText = (t: string) => setDraft(agent.key, t);
  // The owner’s choice (2026-10-04): when a live Claude conversation can take a message in place ("Send into the
  // conversation"), that is what Enter does, here and in the app panel, without a dialog
  const relay = agent.provider === 'claude' ? agent.send.find((o) => o.mode === 'queue') : undefined;
  const [mode, setMode] = useState<AgentSendMode | undefined>(relay?.mode ?? agent.send[0]?.mode);
  const [perm, setPerm] = useState<AgentPermission>('read-only');
  const [chosen, setChosen] = useState<Tuning | undefined>(() => loadTuning(agent.key));
  const [busy, setBusy] = useState(false);
  const [aside, setAside] = useState(false);
  const [copied, setCopied] = useState<{ at: number; text: string }>();
  const [showOpts, setShowOpts] = useState(false);
  const sendingElsewhere = useApp((s) => !!s.sendLocks[agent.key]);
  // until the user picks something, the next turn runs with what the session last ran with
  const tuning = chosen ?? ranWith;
  const changeTuning = (t: Tuning) => {
    setChosen(t);
    saveTuning(agent.key, t);
  };
  const opt = agent.send.find((o) => o.mode === mode) ?? agent.send[0];
  useEffect(() => {
    if (!agent.send.some((o) => o.mode === mode)) setMode((agent.provider === 'claude' ? agent.send.find((o) => o.mode === 'queue') : undefined)?.mode ?? agent.send[0]?.mode);
  }, [agent.send, agent.provider, mode]);

  /** Send via the app: nothing is sent from here. The message goes to the clipboard and the app opens for a paste. */
  const handToApp = async (body: string, open: boolean) => {
    if (!agent.app || !body) return;
    try {
      if (!navigator.clipboard) throw new Error('No clipboard');
      await navigator.clipboard.writeText(body);
    } catch {
      toast(open ? 'Your message could not be copied, so the app was not opened.' : 'Your message could not be copied.', 'danger');
      return;
    }
    setCopied({ at: Date.now(), text: body });
    if (!open) return toast('Copied again', 'ok');
    setText('');
    openAppLink(agent.app.link);
  };

  /**
   * Send the typed message with one of the session's options. A message relayed into a live Claude conversation goes
   * without a dialog: Enter (or Send) is the choice, as the owner asked on 2026-10-04; it runs with that conversation's own
   * permissions, which the hint says. Forks, Codex queues and anything that may change files still ask first. In the
   * simple composer (the owner, 2026-10-08) a Codex queue goes on Enter the same way, with the thread's own permissions stated in the box.
   */
  const sendWith = async (o: AgentSendOption, permission: AgentPermission, how: { direct?: boolean } = {}): Promise<boolean> => {
    const body = text.trim();
    if (!body || busy || running) return false;
    const tune = o.mode === 'queue' ? {} : cleanTuning(tuning, options?.[agent.provider]);
    const relayed = o.mode === 'queue' && (agent.provider === 'claude' || !!how.direct);
    const confirmNeeded = !relayed && (o.mode !== 'continue' || permission !== 'read-only');
    if (confirmNeeded) {
      const lines = [
        o.detail,
        o.permissions.length ? `Permission: ${permissionLabel(permission, agent.provider)}${permission === 'read-only' ? '.' : `. The agent may change files in ${agent.cwd} without asking.`}` : '',
        o.status === 'implemented-unverified' ? 'This hasn\'t been tried on this PC yet.' : '',
        tune.model || tune.effort ? `Model: ${tuningText(tune, options)}.` : '',
        `It runs on your ${providerLabel(agent.provider)} plan.`,
      ].filter(Boolean);
      // a queued Codex message runs with the thread's own permissions, so a thread that can change files is a warning too
      const queuedWithWrites = o.mode === 'queue' && !!agent.sandbox && agent.sandbox !== 'read-only';
      const r = await ask({ title: `${o.label}?`, message: lines.join(' '), confirmLabel: verbFor(o.mode, agent.provider), danger: permission !== 'read-only' || queuedWithWrites });
      if (!r.ok) return false;
    }
    // one send per session at a time, whichever view of the conversation it comes from
    if (!useApp.getState().lockSend(agent.key)) return false;
    setBusy(true);
    try {
      // the server still requires the explicit flag for anything but a plain read-only continue: the key press is it
      const turn = await withWriterCheck(ask, (allowExternalWriters) => api.agentSend(agent.provider, agent.sessionId, { text: body, mode: o.mode, permission, ...tune, confirmed: confirmNeeded || relayed || undefined, allowExternalWriters }));
      if (!turn) return false;
      setText('');
      // the message is handed over: an app conversation goes back to its app panel, which shows the turn running and
      // then its options again (it used to flip back into this composer when the turn ended)
      if (agent.app) setAside(false);
      onSent(turn);
      return true;
    } catch (e) {
      toast(errText(e), 'danger');
      return false;
    } finally {
      setBusy(false);
      useApp.getState().unlockSend(agent.key);
    }
  };

  if (simple) {
    // forking: the first message of a new session, with its permission and model, chosen on purpose from up top
    const forkOpt = agent.send.find((o) => o.mode === 'fork');
    if (forking && forkOpt) {
      const fp = forkOpt.permissions.length ? perm : 'read-only';
      const fork = () => void sendWith(forkOpt, fp).then((sent) => sent && onForkDone?.());
      return (
        <div className="ag-composer ag-simple forking">
          <textarea
            className="textarea"
            value={text}
            rows={Math.min(8, Math.max(2, text.split('\n').length))}
            placeholder="The first message of the new conversation. Enter starts it, Shift+Enter adds a new line."
            aria-label="First message of the new conversation"
            autoFocus
            disabled={running}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                fork();
              }
              if (e.key === 'Escape') onForkDone?.();
            }}
          />
          <div className="ag-composer-bar">
            <span className="ag-mode" title={forkOpt.detail}>
              <GitFork size={12} aria-hidden /> Copy into a new conversation
              {forkOpt.status === 'implemented-unverified' ? <i>unverified</i> : null}
            </span>
            {forkOpt.permissions.length ? (
              <select className={`select perm p-${fp}`} value={fp} onChange={(e) => setPerm(e.target.value as AgentPermission)} aria-label="Permission for the new conversation">
                {forkOpt.permissions.map((p) => (
                  <option key={p} value={p}>
                    {permissionLabel(p, agent.provider)}
                  </option>
                ))}
              </select>
            ) : null}
            <TuningPicker provider={agent.provider} value={tuning} onChange={changeTuning} options={options} session={ranWith} />
            <span className="grow" />
            <button className="btn ghost" onClick={() => onForkDone?.()}>
              Cancel
            </button>
            <button className="btn primary" disabled={!text.trim() || busy || running || sendingElsewhere} onClick={fork}>
              <GitFork size={13} /> Fork and send
            </button>
          </div>
        </div>
      );
    }
    // otherwise one message box: Enter sends straight into this conversation, by Claude's relay into a live
    // conversation, Codex's queue into its thread, or a continue of an idle session (read-only unless chosen)
    const direct = (agent.provider === 'claude' ? agent.send.find((o) => o.mode === 'queue') : undefined) ?? agent.send.find((o) => o.mode === 'continue') ?? agent.send.find((o) => o.mode === 'queue');
    const viaApp = !direct && !!agent.app;
    const cp: AgentPermission = direct?.mode === 'continue' && direct.permissions.length ? perm : 'read-only';
    const own = direct?.mode === 'queue' && agent.provider === 'codex' ? codexPermissionsLabel(agent.sandbox, agent.approval) : '';
    const where = agent.provider === 'codex' ? 'thread' : 'conversation';
    const placeholder = running
      ? 'Replying…'
      : busy
        ? 'Sending…'
        : direct?.mode === 'queue'
          ? `Message. Enter sends it into the ${where}, with its own permissions${own ? ` (${own})` : ''}. Shift+Enter for a new line.`
          : direct
            ? `Message. Enter continues this conversation (${permissionLabel(cp, agent.provider).toLowerCase()}). Shift+Enter for a new line.`
            : viaApp
              ? `It is not open in the ${appName(agent.provider)} right now: Enter copies your message and opens the conversation there.`
              : (agent.sendBlockedReason ?? 'You can\'t send messages to this conversation from here.');
    return (
      <div className="ag-composer ag-simple">
        <div className="ag-simple-box">
          <textarea
            className="textarea"
            value={text}
            rows={Math.min(8, Math.max(2, text.split('\n').length))}
            placeholder={placeholder}
            aria-label={`Message to ${agent.title}`}
            disabled={running}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              const body = text.trim();
              if (!body || busy || sendingElsewhere) return;
              if (direct) void sendWith(direct, cp, { direct: true });
              else if (viaApp) void handToApp(body, true);
              else toast(agent.sendBlockedReason ?? 'You can\'t send messages to this conversation from here.', 'info');
            }}
          />
          {direct?.mode === 'continue' ? (
            <button className="ag-simple-opts" aria-pressed={showOpts} onClick={() => setShowOpts((v) => !v)} title="Permission and model for the next message" aria-label="Permission and model for the next message">
              <SlidersHorizontal size={13} />
            </button>
          ) : null}
        </div>
        {showOpts && direct?.mode === 'continue' ? (
          <div className="ag-composer-bar">
            {direct.permissions.length ? (
              <select className={`select perm p-${cp}`} value={cp} onChange={(e) => setPerm(e.target.value as AgentPermission)} aria-label="Permission for this message">
                {direct.permissions.map((p) => (
                  <option key={p} value={p}>
                    {permissionLabel(p, agent.provider)}
                  </option>
                ))}
              </select>
            ) : null}
            <TuningPicker provider={agent.provider} value={tuning} onChange={changeTuning} options={options} session={ranWith} />
          </div>
        ) : null}
        {copied && !text.trim() ? (
          <div className="ag-apphome-copied" role="status">
            <Check size={12} aria-hidden /> Copied at {new Date(copied.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}. Paste it in the app with Ctrl+V, then press Enter.
            <button className="btn sm ghost" onClick={() => void handToApp(copied.text, false)}>
              Copy again
            </button>
          </div>
        ) : null}
      </div>
    );
  }

  // A conversation an app owns continues there. When Claude can relay into it while it is live, Enter sends a typed
  // message straight in (the owner’s choice, 2026-10-04); a fork, or a queued message for Codex, is a separate step.
  if (agent.app && !(aside && opt)) {
    return (
      <AppHome
        app={agent.app}
        provider={agent.provider}
        options={agent.send}
        blockedReason={agent.sendBlockedReason}
        text={text}
        onText={setText}
        copiedAt={copied?.at}
        onSend={() => void handToApp(text.trim(), true)}
        onCopyAgain={() => void (copied && handToApp(copied.text, false))}
        onPick={(m) => (setMode(m), setAside(true))}
        {...(relay ? { relay, onRelay: () => void sendWith(relay, 'read-only'), sending: busy || running } : {})}
      />
    );
  }

  if (!opt) {
    return (
      <div className="ag-composer blocked">
        <span>{agent.sendBlockedReason ?? 'You can\'t send messages to this conversation from here.'}</span>
        {agent.terminalCommand ? (
          <button className="btn sm ghost" onClick={() => void navigator.clipboard?.writeText(agent.terminalCommand!).then(() => toast('Command copied', 'ok'))}>
            <Copy size={12} /> {agent.terminalCommand}
          </button>
        ) : null}
      </div>
    );
  }

  const permission = opt.permissions.length ? perm : 'read-only';
  return (
    <div className="ag-composer">
      <textarea
        className="textarea"
        value={text}
        rows={Math.min(8, Math.max(2, text.split('\n').length))}
        placeholder={running ? 'Replying…' : `Message ${providerLabel(agent.provider)}. Enter to send, Shift+Enter for a new line.`}
        aria-label={`Message to ${agent.title}`}
        autoFocus={!!agent.app}
        disabled={running}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void sendWith(opt, permission);
          }
        }}
      />
      <div className="ag-composer-bar">
        {agent.send.length > 1 ? (
          <select className="select" value={opt.mode} onChange={(e) => setMode(e.target.value as AgentSendMode)} aria-label="How to send">
            {agent.send.map((o) => (
              <option key={o.mode} value={o.mode}>
                {o.label}
                {o.status === 'implemented-unverified' ? ' (unverified)' : ''}
              </option>
            ))}
          </select>
        ) : (
          <span className="ag-mode" title={opt.detail}>
            {opt.label}
            {opt.status === 'implemented-unverified' ? <i>unverified</i> : null}
          </span>
        )}
        {opt.permissions.length ? (
          <select className={`select perm p-${permission}`} value={permission} onChange={(e) => setPerm(e.target.value as AgentPermission)} aria-label="Permission for this message">
            {opt.permissions.map((p) => (
              <option key={p} value={p}>
                {permissionLabel(p, agent.provider)}
              </option>
            ))}
          </select>
        ) : null}
        <TuningPicker
          provider={agent.provider}
          value={tuning}
          onChange={changeTuning}
          options={options}
          session={ranWith}
          disabledReason={opt.mode === 'queue' ? `A ${agent.provider === 'claude' ? 'relayed' : 'queued'} message runs with the live ${agent.provider === 'claude' ? 'session' : 'thread'}'s own model and reasoning level.` : undefined}
        />
        <span className="ag-composer-hint">{opt.detail}</span>
        <span className="grow" />
        {agent.app ? (
          <button className="btn ghost" onClick={() => setAside(false)} title={`Back to continuing it in the ${appName(agent.provider)}`}>
            Back
          </button>
        ) : null}
        <button className="btn primary" disabled={!text.trim() || busy || running || sendingElsewhere} onClick={() => void sendWith(opt, permission)}>
          <SendHorizontal size={13} /> {verbFor(opt.mode, agent.provider)}
        </button>
      </div>
    </div>
  );
}

/**
 * The composer for a conversation the provider's app owns. Its main action opens the conversation there. With a message
 * typed, Enter and the main button send it straight into the conversation when it is live and Claude can relay into it
 * (the owner’s choice, 2026-10-04); otherwise "Send via … app" copies it so it can be pasted in the app, which stays available
 * as the second way. Other things Agentic OS can send it (a fork for Claude, a queued message for Codex) are offered
 * second, as before, and take the typed message with it.
 */
function AppHome(props: {
  app: AgentAppConversation;
  provider: AgentProvider;
  /** What Agentic OS itself can send this conversation: a relayed message or a fork for Claude, a queued message for Codex. */
  options: AgentSendOption[];
  blockedReason?: string;
  text: string;
  onText: (text: string) => void;
  copiedAt?: number;
  onSend: () => void;
  onCopyAgain: () => void;
  onPick: (mode: AgentSendMode) => void;
  /** The live relay ("Send into the conversation"), when Claude can deliver into this conversation now. */
  relay?: AgentSendOption;
  onRelay?: () => void;
  /** A message is being sent, or a turn is running in this session. */
  sending?: boolean;
}) {
  const { app, provider, text, relay } = props;
  // the relay is the main action when there is one, so it is not repeated among the second choices
  const options = relay ? props.options.filter((o) => o.mode !== relay.mode) : props.options;
  const icon = (mode: AgentSendMode) => (mode === 'fork' ? <GitFork size={13} /> : provider === 'claude' ? <MessageSquareShare size={13} /> : <ListPlus size={13} />);
  const where = appName(provider);
  const name = app.title ? `“${app.title}”` : 'This conversation';
  const typed = !!text.trim();
  return (
    <div className="ag-composer ag-apphome">
      <div className="ag-apphome-top">
        <span className="ag-apphome-icon" aria-hidden>
          <AppWindow size={18} />
        </span>
        <div className="ag-apphome-text">
          <b>{app.current ? `Lives in the ${where}` : `Earlier part of a ${where} conversation`}</b>
          <span>
            {app.current ? 'Continue it in the app, so its history stays in one place.' : `${name} now continues in a newer conversation, and the app opens that one.`}
            {app.archived ? ' It is archived there.' : ''}{' '}
            {relay ? 'Enter sends what you type here straight into the conversation, with its permissions. “Send via the app” copies it for you to paste there instead.' : 'A message you type here is copied for you to paste there. The app doesn\'t send it.'}
          </span>
        </div>
      </div>
      <textarea
        className="textarea"
        value={text}
        rows={Math.min(8, Math.max(2, text.split('\n').length))}
        placeholder={relay ? (props.sending ? 'Sending into the conversation…' : 'Message. Enter sends it into the conversation, Shift+Enter for a new line.') : 'Message for the app. Enter copies it and opens the conversation, Shift+Enter for a new line.'}
        aria-label={relay ? `Message to send into ${app.title ?? 'this conversation'}` : `Message to send via the ${where} to ${app.title ?? 'this conversation'}`}
        onChange={(e) => props.onText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && typed) {
            e.preventDefault();
            if (!relay) props.onSend();
            else if (!props.sending) props.onRelay?.();
          }
        }}
      />
      {props.copiedAt && !typed ? (
        <div className="ag-apphome-copied" role="status">
          <Check size={12} aria-hidden /> Copied at {new Date(props.copiedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}. Paste it in the app with Ctrl+V, then press Enter.
          <button className="btn sm ghost" onClick={props.onCopyAgain}>
            Copy again
          </button>
        </div>
      ) : null}
      <div className="ag-composer-bar">
        <span className="grow" />
        {options.map((o) => (
          <button key={o.mode} className="btn ghost" title={o.detail} onClick={() => props.onPick(o.mode)}>
            {icon(o.mode)} {o.label}
          </button>
        ))}
        {options.length === 0 ? (
          <button className="btn ghost" disabled title={props.blockedReason}>
            {icon(provider === 'claude' ? 'fork' : 'queue')} {provider === 'claude' ? 'Copy into a new conversation' : 'Queue into the thread'}
          </button>
        ) : null}
        {typed && relay ? (
          <>
            <button className="btn ghost" onClick={props.onSend} title={`Copies your message to the clipboard and opens the conversation in the ${where}, where you paste it. Your browser may ask before it opens the app.`}>
              <AppWindow size={13} aria-hidden /> Send via {where}
            </button>
            <button className="btn primary" onClick={props.onRelay} disabled={props.sending} title={relay.detail}>
              <SendHorizontal size={13} aria-hidden /> {relay.label}
            </button>
          </>
        ) : typed ? (
          <button className="btn primary ag-applink" onClick={props.onSend} title={`Copies your message to the clipboard and opens the conversation in the ${where}, where you paste it. Your browser may ask before it opens the app.`}>
            <AppWindow size={13} aria-hidden /> Send via {where}
          </button>
        ) : (
          <AppLink app={app} provider={provider} className="btn primary ag-applink" />
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ details

function Details({ agent, turns, options, onFocusActivity }: { agent: AgentSummary; turns: AgentTurn[]; options?: AgentOptions; onFocusActivity?: (e: ActivityEvent) => void }) {
  const ws = useWs();
  const orch = useApp((s) => s.orch);
  const toast = useApp((s) => s.toast);
  const openProject = useApp((s) => s.openProject);
  const project = agent.projectId ? ws?.projects.find((p) => p.id === agent.projectId) : undefined;
  const copy = (text: string, what: string) => void navigator.clipboard?.writeText(text).then(() => toast(`${what} copied`, 'ok'));

  return (
    <aside className="ag-details" aria-label="Conversation details">
      <section>
        <h3>Session</h3>
        <dl className="kv">
          <dt>State</dt>
          <dd>
            {STATE[agent.state]} <span className="faint">({STATE_SOURCE[agent.stateSource]})</span>
          </dd>
          <dt>Origin</dt>
          <dd>{ORIGIN[agent.origin]}</dd>
          {agent.app ? (
            <>
              <dt>Lives in</dt>
              <dd>
                {appName(agent.provider)}
                {agent.app.archived ? ', archived' : ''}
                {agent.app.current ? '' : <span className="faint"> (an earlier conversation of it)</span>}
              </dd>
              {agent.app.sessionId !== agent.sessionId ? (
                <>
                  <dt>App id</dt>
                  <dd className="mono ag-copyable" onClick={() => copy(agent.app!.sessionId, 'App conversation id')} title={`Copy the ${appName(agent.provider)}'s id for this conversation`}>
                    {agent.app.sessionId}
                  </dd>
                </>
              ) : null}
            </>
          ) : agent.origin === 'agentic-os' ? (
            <>
              <dt>Lives in</dt>
              <dd>Lattice Aspect</dd>
            </>
          ) : null}
          <dt>Session</dt>
          <dd className="mono ag-copyable" onClick={() => copy(agent.sessionId, 'Session id')} title="Copy">
            {agent.sessionId}
          </dd>
          {agent.provider === 'codex' && codexPermissionsLabel(agent.sandbox, agent.approval) ? (
            <>
              <dt>Permissions</dt>
              <dd title="Codex's sandbox and approval settings for this conversation, from its last reply. A waiting message runs with these.">
                {codexPermissionsLabel(agent.sandbox, agent.approval)} <span className="faint">(its own)</span>
              </dd>
            </>
          ) : null}
          <dt>Folder</dt>
          <dd className="mono">{agent.cwd ?? '—'}</dd>
          {agent.startedAt ? (
            <>
              <dt>Started</dt>
              <dd>{relTime(agent.startedAt)}</dd>
            </>
          ) : null}
          <dt>Last activity</dt>
          <dd>{relTime(agent.lastActivityAt)}</dd>
          {agent.pid ? (
            <>
              <dt>Process</dt>
              <dd className="mono">{agent.pid}</dd>
            </>
          ) : null}
        </dl>
        {agent.terminalCommand ? (
          <button className="ag-cmd" onClick={() => copy(agent.terminalCommand!, 'Command')} title={/--fork-session|^codex fork /.test(agent.terminalCommand) ? 'Copy the command that opens a copy of this conversation in a terminal (the original doesn\'t change)' : 'Copy the command that opens this conversation in a terminal'}>
            <SquareTerminal size={12} /> <code>{agent.terminalCommand}</code> <Copy size={11} />
          </button>
        ) : null}
      </section>

      <section>
        <h3>Project</h3>
        {project ? (
          <button className="ag-project-open" onClick={() => openProject(project.id)} title="Open the project page">
            <FolderGit2 size={12} /> <span className="t">{project.name}</span>
          </button>
        ) : (
          <div className="faint small">No project. A conversation belongs to a project when it runs in the project's folder or edits files there.</div>
        )}
      </section>

      {agent.sessionId.startsWith('turn_') ? null : (
        <section>
          <h3>Recent activity</h3>
          <SessionActivity sessionKey={agent.key} projectId={agent.projectId} onFocus={onFocusActivity} />
        </section>
      )}

      {orch ? (
        <section>
          <h3>Reviews and handoffs</h3>
          <OutboxList session={agent.key} compact empty="None to or from this conversation." />
        </section>
      ) : null}

      <section>
        <h3>Replies started here</h3>
        {turns.length === 0 ? <div className="faint small">None yet. Messages you send from here appear with their outcome.</div> : null}
        {turns.map((t) => (
          <div key={t.id} className={`ag-turn st-${t.state}`}>
            <div className="ag-turn-top">
              <span className={`ag-turn-state st-${t.state}`}>{t.state}</span>
              <span>{kindLabel(t)}</span>
              <span>{t.kind === 'queue' ? `${t.provider === 'claude' ? "Session's" : "Thread's"} own permissions` : permissionLabel(t.permission, t.provider)}</span>
              {t.model || t.effort ? <span className="ag-turn-tune">{tuningText(t, options)}</span> : null}
              <span className="grow" />
              <time>{relTime(t.startedAt)}</time>
            </div>
            <div className="ag-turn-msg">{t.message.slice(0, 160)}</div>
            {t.costUsd !== undefined ? <div className="faint tiny">${t.costUsd.toFixed(3)}</div> : null}
            {t.error ? <div className="ag-turn-err">{t.error.slice(0, 300)}</div> : null}
            {t.note ? <div className="faint tiny">{t.note}</div> : null}
          </div>
        ))}
      </section>
    </aside>
  );
}

// ------------------------------------------------------------------ new agent

/** Start a new agent in a project: shared by the Agents view and the Canvas, which shows it over the workspace. */
export function NewAgentDialog({ draft, onClose, onStarted }: { draft?: NewAgentDraft; onClose: () => void; onStarted: (t: AgentTurn) => void }) {
  const ws = useWs();
  const providers = useApp((s) => s.providers);
  const ask = useApp((s) => s.ask);
  const toast = useApp((s) => s.toast);
  const selectedProjectId = useApp((s) => s.selectedProjectId);
  const projects = (ws?.projects ?? []).filter((p) => !p.archived && p.rootPath);
  const [provider, setProvider] = useState<AgentProvider>(draft?.provider ?? 'claude');
  const [projectId, setProjectId] = useState(() => projects.find((p) => p.id === (draft?.projectId ?? selectedProjectId))?.id ?? projects[0]?.id ?? '');
  const [permission, setPermission] = useState<AgentPermission>('read-only');
  const options = useAgentOptions();
  const [tuning, setTuning] = useState<Tuning>(() => loadTuning(`new:${draft?.provider ?? 'claude'}`) ?? {});
  const [text, setText] = useState(draft?.text ?? '');
  const [busy, setBusy] = useState(false);
  const project = projects.find((p) => p.id === projectId);
  const perms: AgentPermission[] = provider === 'claude' ? ['read-only', 'edits', 'auto'] : ['read-only', 'edits'];
  const status = providers?.find((p) => p.provider === provider);

  const start = async () => {
    if (!text.trim() || !project) return;
    const tune = cleanTuning(tuning, options?.[provider]);
    if (permission !== 'read-only') {
      const model = tune.model || tune.effort ? ` Model: ${tuningText(tune, options)}.` : '';
      const r = await ask({ title: `Start with ${permissionLabel(permission, provider)}?`, message: `The agent may change files in ${project.rootPath} without asking.${model} It runs on your ${providerLabel(provider)} plan.`, confirmLabel: 'Start agent', danger: true });
      if (!r.ok) return;
    }
    setBusy(true);
    try {
      const turn = await withWriterCheck(ask, (allowExternalWriters) => api.agentNew({ provider, projectId, text: text.trim(), permission, ...tune, confirmed: permission !== 'read-only' || undefined, allowExternalWriters }));
      if (turn) onStarted(turn);
    } catch (e) {
      toast(errText(e), 'danger');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="New agent"
      onClose={onClose}
      size="narrow"
      footer={
        <>
          <span className="faint small">
            {provider === 'codex' ? "Starts through Codex in the project folder, so it's a Codex app conversation that Continue in Codex app opens. Where the Codex app lists it in its sidebar is up to Codex." : 'Runs in the background in the project folder.'} Each message uses your {providerLabel(provider)} plan.
          </span>
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={!text.trim() || !project || busy || status?.available === false} onClick={() => void start()}>
            <Bot size={13} /> Start agent
          </button>
        </>
      }
    >
      <div className="ag-new">
        <div className="seg" role="group" aria-label="Provider">
          {(['claude', 'codex'] as const).map((p) => (
            <button key={p} aria-pressed={provider === p} onClick={() => (setProvider(p), setPermission('read-only'), setTuning(loadTuning(`new:${p}`) ?? {}))}>
              <ProviderMark p={p} /> {cliName(p)}
            </button>
          ))}
        </div>
        {status?.available === false ? <div className="ag-note err">{status.displayName} isn't available on this PC.</div> : null}
        <label className="field">
          <span className="label">Project</span>
          <select className="select" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          {project ? <span className="faint tiny mono">{project.rootPath}</span> : <span className="faint tiny">None of your projects has a folder on this PC.</span>}
        </label>
        <label className="field">
          <span className="label">Permission</span>
          <select className="select" value={permission} onChange={(e) => setPermission(e.target.value as AgentPermission)}>
            {perms.map((p) => (
              <option key={p} value={p}>
                {permissionLabel(p, provider)}
              </option>
            ))}
          </select>
        </label>
        <div className="field">
          <span className="label">Model and reasoning</span>
          <div className="ag-tune-row">
            <TuningPicker provider={provider} value={tuning} onChange={(t) => (setTuning(t), saveTuning(`new:${provider}`, t))} options={options} />
          </div>
        </div>
        <label className="field">
          <span className="label">First message</span>
          <textarea className="textarea" rows={5} value={text} onChange={(e) => setText(e.target.value)} placeholder="What should the agent do?" />
        </label>
      </div>
    </Modal>
  );
}

/**
 * Other agents look like they are changing files in this repository (the service saw them working, or editing in the
 * last quarter hour). Agentic OS cannot lock agents started elsewhere, so it asks before adding a writer.
 */
async function withWriterCheck<T>(ask: (r: { title: string; message?: string; confirmLabel?: string; danger?: boolean }) => Promise<{ ok: boolean }>, send: (allowExternalWriters?: boolean) => Promise<T>): Promise<T | undefined> {
  try {
    return await send();
  } catch (e) {
    const err = e as ApiError;
    if (err.code !== 'EXTERNAL_WRITERS') throw e;
    const r = await ask({ title: 'Other agents are changing files here', message: `${(err.issues ?? []).join('; ')}. The app only lets one of its own agents edit a repository at a time, but it can't stop agents started elsewhere. Add another agent that edits anyway?`, confirmLabel: 'Go ahead', danger: true });
    if (!r.ok) return undefined;
    return send(true);
  }
}

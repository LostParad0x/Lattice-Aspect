import '@xyflow/react/dist/style.css';
import '../styles/canvas.css';
import '../styles/canvas-halo.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Background, BackgroundVariant, ConnectionMode, MarkerType, ReactFlow, ReactFlowProvider, applyNodeChanges, useReactFlow, type Connection, type FinalConnectionState, type NodeChange, type Viewport } from '@xyflow/react';
import { AlertTriangle, BookOpen, Grid3X3, HelpCircle, LayoutGrid, List, Lock, LockOpen, Maximize2, Minus, MoreHorizontal, Plus, RefreshCw, Search, Undo2, WifiOff, X } from 'lucide-react';
import type { AgentProvider, AgentSummary, AgentTurn } from '@shared/types';
import { agentNodeId, sessionKeyOf, type CanvasCandidate, type CanvasEdge, type CanvasView as View } from '@shared/canvas';
import { api, ApiError } from '../api';
import { useApp, useWs } from '../store';
import { moduleOn } from '../modules';
import { relTime } from '../components/ui';
import { Conversation, NewAgentDialog } from '../agents/AgentsView';
import { confirmCancelPending, confirmDispatch } from '../orchestration/confirm';
import { CardActionsContext, nodeTypes, type CanvasNode, type CardActions } from './nodes';
import { edgeTypes, type CanvasEdgeType } from './edges';
import { AddAgentDrawer, ConnectDialog, EdgePopover, HistoryModal, Legend, Menu, type EdgeActions, type MenuItem } from './panels';
import { CanvasList } from './CanvasList';
import { useCanvasLayout, type LocalLayout } from './useLayout';
import { connectionProblem, kindOf, neighbours, orient, providerName, titleOf } from './model';

/**
 * The Canvas (docs/CANVAS.md): agents as cards on a dotted workspace that pans and zooms, typed lines between them, an
 * attention card, and a docked desk with the Agents view's own conversation. Positions are presentation only; the
 * relationships are saved where the outbox keeps its state; every send still goes through the handoff dialog and its
 * confirmation. Nothing on this page sends, starts or stops anything without the owner doing it, and polling never moves a
 * card that has a place.
 */

const DESK_DEFAULT = 520;
const CARD_W = 264;
const CARD_H = 118;
/** Saved places kept per scope before quiet cards' places are forgotten (the server's limit is 600). */
const COMPACT_AT = 450;
const SNAP: [number, number] = [28, 28];

interface Ghost {
  id: string;
  turnId: string;
  provider: AgentProvider;
  title: string;
  projectName?: string;
  at: { x: number; y: number };
  error?: string;
}

function errText(e: unknown): string {
  // the server's first reason comes along (2026-11-06: "That layout cannot be saved." alone said nothing about which card)
  return e instanceof ApiError ? (e.issues?.length ? `${e.message} ${e.issues[0]}` : e.message) : (e as Error).message;
}

function reducedMotion(): boolean {
  const m = document.documentElement.getAttribute('data-motion');
  if (m === 'off') return true;
  if (m === 'on') return false;
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

function readSession(key: string): string | undefined {
  try {
    return window.sessionStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}
function writeSession(key: string, value: string | undefined): void {
  try {
    if (value) window.sessionStorage.setItem(key, value);
    else window.sessionStorage.removeItem(key);
  } catch {
    // storage unavailable: not remembered
  }
}

/**
 * The Canvas. In a panel, `scope` is the panel's own (two Canvas panels can show two scopes); without it the app's
 * current Canvas request decides. Bringing a card into view still uses the request.
 */
/**
 * How the Canvas works inside a host (the spatial workspace): the host opens a card's conversation in its own panel
 * instead of the desk, owns the scope (so the Canvas shows no picker of its own) and hears which card is selected.
 * Without a host the Canvas keeps its desk and its scope picker; the previous interface, its one caller without a
 * host, was removed on 2026-11-10, so the Canvas panel is the only way it opens now.
 */
export interface CanvasHost {
  openConversation(key: string): void;
  onSelect?(sel: { sessionKey?: string; projectId?: string }): void;
}

export default function CanvasView(props: { scope?: string; host?: CanvasHost } = {}) {
  return (
    <ReactFlowProvider>
      <CanvasInner scopeProp={props.scope} host={props.host} />
    </ReactFlowProvider>
  );
}

/** The session open in the desk, as the Agents view reads it, refreshed while it is open. */
function useDeskAgent(key: string | undefined): { agent?: AgentSummary; error?: string; reload: () => void } {
  const [agent, setAgent] = useState<AgentSummary | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [tick, setTick] = useState(0);
  useEffect(() => {
    setAgent(undefined);
    setError(undefined);
  }, [key]);
  useEffect(() => {
    if (!key) return;
    const [provider, sessionId = ''] = key.split(/:(.*)/s) as ['claude' | 'codex', string];
    let alive = true;
    let timer = 0;
    const load = async () => {
      let working = false;
      try {
        const r = await api.agent(provider, sessionId);
        if (!alive) return;
        setAgent(r.agent);
        setError(undefined);
        working = r.agent.state === 'working' || !!r.agent.turn;
      } catch (e) {
        if (alive) setError(errText(e));
      } finally {
        if (alive) timer = window.setTimeout(load, working ? 3000 : 9000);
      }
    };
    void load();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [key, tick]);
  return { agent, error, reload: useCallback(() => setTick((t) => t + 1), []) };
}

function CanvasInner({ scopeProp, host }: { scopeProp?: string; host?: CanvasHost }) {
  const ws = useWs();
  const request = useApp((s) => s.canvasRequest);
  const openCanvas = useApp((s) => s.openCanvas);
  const openAgents = useApp((s) => s.openAgents);
  const openLiveActivity = useApp((s) => s.openLiveActivity);
  const openProject = useApp((s) => s.openProject);
  const setModal = useApp((s) => s.setModal);
  const toast = useApp((s) => s.toast);
  const ask = useApp((s) => s.ask);
  const bumpOrch = useApp((s) => s.bumpOrch);
  const orchRev = useApp((s) => s.orchRev);
  const modal = useApp((s) => s.modal);
  const rf = useReactFlow<CanvasNode, CanvasEdgeType>();
  const hostRef = useRef(host);
  hostRef.current = host;
  const hosted = !!host;
  const projects = useMemo(() => (ws?.projects ?? []).filter((p) => !p.archived).sort((a, b) => a.name.localeCompare(b.name)), [ws?.projects]);
  const projectList = useMemo(() => projects.map((p) => ({ id: p.id, name: p.name })), [projects]);
  // a project scope whose project is gone falls back to all projects
  const wanted = scopeProp ?? request.scope;
  const scope = wanted === 'all' || projects.some((p) => `project:${p.id}` === wanted) ? wanted : 'all';
  const scopeProject = scope.startsWith('project:') ? scope.slice('project:'.length) : undefined;

  // ---------------------------------------------------------------- the read model, polled; polls never move cards
  const [view, setView] = useState<View | undefined>();
  const [loadErr, setLoadErr] = useState<string | undefined>();
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const manualRefresh = useRef(false);
  useEffect(() => {
    let alive = true;
    let timer = 0;
    const load = async () => {
      let busy = false;
      try {
        if (document.visibilityState !== 'hidden') {
          const v = await api.canvas(scope);
          if (!alive) return;
          setView(v);
          setLoadErr(undefined);
          if (manualRefresh.current) { manualRefresh.current = false; toast('Canvas refreshed.'); }
          busy = v.agents.some((a) => a.state === 'working' || !!a.ownedTurnId) || v.dispatches.some((d) => d.state === 'pending-approval' || d.state === 'approved' || d.state === 'dispatching');
        }
      } catch (e) {
        if (alive) { manualRefresh.current = false; setLoadErr(errText(e)); }
      } finally {
        if (alive) timer = window.setTimeout(load, busy ? 3500 : 8000);
      }
    };
    void load();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [scope, tick, orchRev, toast]);
  const current = view?.scope === scope ? view : undefined;

  const L = useCanvasLayout(scope, current?.layout, current?.layoutReadOnly);
  const layout = L.layout;
  // effects and callbacks reach the layout through a ref, so they do not restart on every render (a restarted poller
  // could otherwise never fire on a busy page)
  const Lref = useRef(L);
  Lref.current = L;

  // ---------------------------------------------------------------- local UI state
  const [ghosts, setGhosts] = useState<Ghost[]>([]);
  // in a host the desk is the host's own panel: opening a card opens its conversation there, and no desk opens here
  const [deskKey, setDeskKeyState] = useState<string | undefined>(() => (host ? undefined : readSession('aos.canvas.desk')));
  const setDeskKey = useCallback((k: string | undefined) => {
    if (hostRef.current) {
      if (k) hostRef.current.openConversation(k);
      return;
    }
    setDeskKeyState(k);
    writeSession('aos.canvas.desk', k);
  }, []);
  const desk = useDeskAgent(deskKey);
  const [deskDraft, setDeskDraft] = useState<number | undefined>();
  const [query, setQuery] = useState('');
  const [drawer, setDrawer] = useState<{ q?: string } | undefined>();
  const [showNew, setShowNew] = useState(false);
  const [connect, setConnect] = useState<{ source: string; target?: string } | undefined>();
  const [connecting, setConnecting] = useState<string | undefined>();
  const [menu, setMenu] = useState<{ id: string; at: { x: number; y: number } } | undefined>();
  const [pop, setPop] = useState<{ edge: CanvasEdge; at: { x: number; y: number } } | undefined>();
  const [history, setHistory] = useState<CanvasEdge | undefined>();
  const [legend, setLegend] = useState<{ x: number; y: number } | undefined>();
  const [more, setMore] = useState<{ x: number; y: number } | undefined>();
  const [notice, setNotice] = useState<{ text: string; undo?: () => void } | undefined>();
  const [listMode, setListMode] = useState(() => readSession('aos.canvas.list') === '1');
  const importRef = useRef<HTMLInputElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(undefined), 9000);
    return () => window.clearTimeout(t);
  }, [notice]);

  // ---------------------------------------------------------------- nodes: saved place, else the first place the server proposed
  const shownIds = useMemo(() => {
    const s = new Set<string>();
    if (!current) return s;
    for (const a of current.agents) if (!layout?.nodes[a.nodeId]?.hidden) s.add(a.nodeId);
    for (const p of current.projects) if (!layout?.nodes[p.nodeId]?.hidden) s.add(p.nodeId);
    // in a host the bell already says when nothing needs the owner: the card shows only when something does
    if (!hosted || current.attention.length) s.add('attention');
    return s;
  }, [current, layout, hosted]);
  const hiddenIds = useMemo(() => new Set(Object.entries(layout?.nodes ?? {}).filter(([, p]) => p.hidden).map(([id]) => id)), [layout]);

  // cards that have no place yet get the server's first place, saved once; existing places are never changed by a poll
  useEffect(() => {
    if (!current || !layout || current.layoutReadOnly) return;
    const missing = [...shownIds].filter((id) => !layout.nodes[id] && current.seeds[id]);
    if (!missing.length) return;
    Lref.current.change((l) => {
      const nodes = { ...l.nodes };
      for (const id of missing) {
        const a = current.agents.find((x) => x.nodeId === id);
        nodes[id] = { ...current.seeds[id]!, ...(a ? { label: a.title.slice(0, 120) } : {}) };
      }
      // a layout keeps at most 600 cards: past 450, places of cards not shown now, not pinned and not removed are
      // forgotten (such a card gets a fresh first place if it comes back); pins and removals are always kept
      if (Object.keys(nodes).length > COMPACT_AT) for (const [id, p] of Object.entries(nodes)) if (!shownIds.has(id) && !p.pinned && !p.hidden) delete nodes[id];
      return { ...l, nodes };
    });
  }, [current, layout, shownIds]);

  const [nodes, setNodes] = useState<CanvasNode[]>([]);
  const onNodesChange = useCallback((changes: NodeChange<CanvasNode>[]) => setNodes((nds) => applyNodeChanges(changes, nds)), []);
  const selectedId = useMemo(() => nodes.find((n) => n.selected)?.id, [nodes]);
  // in a host, the selected card leads linked panels (its session, else its project); a poll never re-announces it
  const viewRef = useRef(current);
  viewRef.current = current;
  useEffect(() => {
    const h = hostRef.current;
    const v = viewRef.current;
    if (!h?.onSelect || !selectedId || !v) return;
    const a = v.agents.find((x) => x.nodeId === selectedId);
    const projectId = a ? (a.primaryProjectId ?? a.memberships[0]?.projectId) : v.projects.find((x) => x.nodeId === selectedId)?.id;
    if (a || projectId) h.onSelect({ ...(a ? { sessionKey: a.key } : {}), ...(projectId ? { projectId } : {}) });
  }, [selectedId]);
  const nb = useMemo(() => (current && selectedId ? neighbours(current.edges, selectedId) : undefined), [current, selectedId]);
  const needle = query.trim().toLowerCase();
  const matches = useCallback((title: string) => !!needle && title.toLowerCase().includes(needle), [needle]);

  useEffect(() => {
    if (!current || !layout) return;
    setNodes((prev) => {
      const before = new Map(prev.map((n) => [n.id, n]));
      const place = (id: string) => {
        const p = before.get(id);
        if (p?.dragging) return p.position;
        const l = layout.nodes[id];
        if (l) return { x: l.x, y: l.y };
        return current.seeds[id] ?? p?.position ?? { x: 0, y: 0 };
      };
      const keep = (id: string) => {
        const p = before.get(id);
        return { ...(p?.measured ? { measured: p.measured } : {}), selected: p?.selected ?? false, ...(p?.dragging ? { dragging: true } : {}) };
      };
      const mark = (id: string, title: string) => ({
        dim: (!!nb && !nb.nodes.has(id)) || (!!needle && !matches(title)),
        match: matches(title),
        target: connecting && connecting !== id && kindOf(id) !== 'attention' ? !connectionProblem(current, connecting, id) : undefined,
      });
      const out: CanvasNode[] = [];
      for (const a of current.agents) {
        if (!shownIds.has(a.nodeId)) continue;
        const names = a.memberships.map((m) => projects.find((p) => p.id === m.projectId)?.name ?? m.projectId);
        out.push({ id: a.nodeId, type: 'agent', position: place(a.nodeId), ...keep(a.nodeId), draggable: !layout.locked, connectable: !a.unavailable, data: { agent: a, projectNames: names, pinned: !!layout.nodes[a.nodeId]?.pinned, inDesk: deskKey === a.key, locked: layout.locked, ...mark(a.nodeId, a.title) } });
      }
      for (const p of current.projects) {
        if (!shownIds.has(p.nodeId)) continue;
        const members = current.agents.filter((a) => shownIds.has(a.nodeId) && a.memberships.some((m) => m.projectId === p.id)).length;
        out.push({ id: p.nodeId, type: 'project', position: place(p.nodeId), ...keep(p.nodeId), draggable: !layout.locked, connectable: true, data: { project: p, members, pinned: !!layout.nodes[p.nodeId]?.pinned, ...mark(p.nodeId, p.name) } });
      }
      if (shownIds.has('attention')) out.push({ id: 'attention', type: 'attention', position: place('attention'), ...keep('attention'), draggable: !layout.locked, connectable: false, data: { items: current.attention, enabled: current.orchestration.enabled, reason: current.orchestration.disabledReason, titleOf: (key?: string) => (key ? current.agents.find((a) => a.key === key)?.title : undefined), dim: !!nb && !nb.nodes.has('attention') } });
      for (const g of ghosts) out.push({ id: g.id, type: 'ghost', position: g.at, draggable: false, connectable: false, selectable: false, data: { provider: g.provider, title: g.title, ...(g.projectName ? { projectName: g.projectName } : {}), ...(g.error ? { error: g.error } : {}) } });
      return out;
    });
  }, [current, layout, shownIds, ghosts, projects, deskKey, nb, needle, matches, connecting]);

  // ---------------------------------------------------------------- lines
  const openEdge = useCallback((edgeId: string, at: { x: number; y: number }) => {
    const e = current?.edges.find((x) => x.id === edgeId);
    if (e) setPop({ edge: e, at });
  }, [current]);
  const edges = useMemo<CanvasEdgeType[]>(() => {
    if (!current) return [];
    const color = (e: CanvasEdge) => (e.type === 'collaboration' ? 'var(--accent)' : e.type === 'dispatch' ? 'var(--accent-strong)' : 'var(--line-3)');
    const list: CanvasEdgeType[] = current.edges
      .filter((e) => shownIds.has(e.source) && shownIds.has(e.target))
      .map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        type: 'cv',
        data: { edge: e, dim: !!nb && !nb.edges.has(e.id), hot: !!nb && nb.edges.has(e.id), onOpen: openEdge },
        ...(e.type === 'collaboration' || e.type === 'dispatch' ? { markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: color(e) } } : {}),
        ariaLabel: `${e.type} line from ${titleOf(current, e.source)} to ${titleOf(current, e.target)}`,
      }));
    if (connect?.target && shownIds.has(connect.source) && shownIds.has(connect.target)) list.push({ id: 'draft', source: connect.source, target: connect.target, type: 'cv', data: { draft: true }, selectable: false });
    return list;
  }, [current, shownIds, nb, openEdge, connect]);

  // ---------------------------------------------------------------- viewport: restored per scope, fitted only on a first visit
  const applied = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!layout || !current || applied.current === scope || listMode) return;
    if (!nodes.length || nodes.some((n) => !n.measured)) return;
    applied.current = scope;
    if (layout.viewport) void rf.setViewport(layout.viewport, { duration: 0 });
    else void rf.fitView({ padding: 0.18, maxZoom: 1, duration: 0 });
  }, [layout, current, nodes, scope, rf, listMode]);
  useEffect(() => {
    applied.current = undefined;
  }, [scope, listMode]);

  const onMoveEnd = useCallback(
    (_e: unknown, vp: Viewport) => {
      if (applied.current !== scope) return;
      const cur = layout?.viewport;
      if (cur && Math.abs(cur.x - vp.x) < 1 && Math.abs(cur.y - vp.y) < 1 && Math.abs(cur.zoom - vp.zoom) < 0.001) return;
      Lref.current.change((l) => ({ ...l, viewport: { x: vp.x, y: vp.y, zoom: vp.zoom } }));
    },
    [layout?.viewport, scope],
  );

  const focusNode = useCallback(
    (id: string) => {
      const n = rf.getNode(id);
      if (!n) return false;
      const w = n.measured?.width ?? 264;
      const h = n.measured?.height ?? 118;
      void rf.setCenter(n.position.x + w / 2, n.position.y + h / 2, { zoom: Math.max(rf.getZoom(), 0.85), duration: reducedMotion() ? 0 : 380 });
      setNodes((nds) => nds.map((x) => (x.selected !== (x.id === id) ? { ...x, selected: x.id === id } : x)));
      return true;
    },
    [rf],
  );

  // ---------------------------------------------------------------- layout changes the owner makes
  // places just taken by cards that are not drawn yet (a quick second add must not land on the first)
  const reserved = useRef<Array<{ x: number; y: number; at: number }>>([]);
  /** The nearest spot to `want` where a card overlaps nothing: a square spiral of grid cells around it. */
  const freeSpot = useCallback(
    (want: { x: number; y: number }) => {
      const now = Date.now();
      reserved.current = reserved.current.filter((r) => now - r.at < 6000);
      const W = CARD_W;
      const H = CARD_H;
      const rects = [...rf.getNodes().map((n) => ({ x: n.position.x, y: n.position.y, w: n.measured?.width ?? W, h: n.measured?.height ?? H })), ...reserved.current.map((r) => ({ x: r.x, y: r.y, w: W, h: H }))];
      const free = (x: number, y: number) => !rects.some((r) => x < r.x + r.w + 56 && r.x < x + W + 56 && y < r.y + r.h + 40 && r.y < y + H + 40);
      let spot = want;
      if (!free(want.x, want.y)) {
        search: for (let k = 1; k < 40; k++)
          for (let dy = -k; dy <= k; dy++)
            for (let dx = -k; dx <= k; dx++) {
              if (Math.max(Math.abs(dx), Math.abs(dy)) !== k) continue;
              const x = want.x + dx * (W + 96);
              const y = want.y + dy * (H + 64);
              if (free(x, y)) {
                spot = { x, y };
                break search;
              }
            }
      }
      reserved.current.push({ ...spot, at: now });
      return spot;
    },
    [rf],
  );
  /** Where a new card goes: beside its project's card when that is on this canvas, else the middle of the view; never on another card. */
  const placeNear = useCallback(
    (projectId?: string) => {
      const p = projectId ? rf.getNode(`project:${projectId}`) : undefined;
      if (p) return freeSpot({ x: p.position.x + 360, y: p.position.y - 40 });
      const r = wrapRef.current?.getBoundingClientRect();
      return freeSpot(rf.screenToFlowPosition({ x: (r?.left ?? 0) + (r?.width ?? 800) / 2 - CARD_W / 2, y: (r?.top ?? 0) + (r?.height ?? 600) / 2 - CARD_H / 2 }));
    },
    [rf, freeSpot],
  );

  const pin = useCallback(
    async (nodeId: string, label: string, projectId?: string) => {
      const at = layout?.nodes[nodeId] && !layout.nodes[nodeId]!.hidden ? layout.nodes[nodeId]! : { ...(layout?.nodes[nodeId] ?? {}), ...placeNear(projectId) };
      Lref.current.change((l) => ({ ...l, nodes: { ...l.nodes, [nodeId]: { x: at.x, y: at.y, pinned: true, label: label.slice(0, 120) } } }), { undoable: true, now: true });
      await Lref.current.flush();
      reload();
    },
    [layout, placeNear, reload],
  );

  const removeFromCanvas = useCallback(
    (nodeId: string) => {
      const title = titleOf(current, nodeId);
      Lref.current.change((l) => ({ ...l, nodes: { ...l.nodes, [nodeId]: { ...(l.nodes[nodeId] ?? { x: 0, y: 0 }), hidden: true, pinned: false } } }), { undoable: true, now: true });
      if (deskKey && sessionKeyOf(nodeId) === deskKey) setDeskKey(undefined);
      setNotice({ text: `Removed ${title.slice(0, 50)} from this canvas. The conversation itself isn't changed.`, undo: () => Lref.current.undo() });
    },
    [current, deskKey, setDeskKey],
  );

  // ---------------------------------------------------------------- the desk
  const openDesk = useCallback(
    (nodeId: string) => {
      if (kindOf(nodeId) === 'project') return openProject(nodeId.slice('project:'.length));
      const a = current?.agents.find((x) => x.nodeId === nodeId);
      if (!a) return;
      if (a.unavailable) return toast(`${a.title} can't be found on this PC.`, 'warn');
      setDeskKey(a.key);
    },
    [current, openProject, setDeskKey, toast],
  );
  const deskWidth = Math.min(deskDraft ?? layout?.deskWidth ?? DESK_DEFAULT, Math.max(360, (wrapRef.current?.parentElement?.clientWidth ?? 1400) - 320));
  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = deskWidth;
    const max = Math.min(1400, (wrapRef.current?.parentElement?.clientWidth ?? 1400) - 320);
    let w = startW;
    const move = (ev: PointerEvent) => {
      w = Math.max(360, Math.min(max, startW + (startX - ev.clientX)));
      setDeskDraft(w);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setDeskDraft(undefined);
      L.change((l) => ({ ...l, deskWidth: Math.round(w) }));
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const resizeByKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const w = Math.max(360, Math.min(1400, deskWidth + (e.key === 'ArrowLeft' ? 40 : -40)));
    L.change((l) => ({ ...l, deskWidth: w }));
  };

  // ---------------------------------------------------------------- starting a new agent: one start, then bind its card
  const onStarted = useCallback(
    (turn: AgentTurn) => {
      setShowNew(false);
      setDrawer(undefined);
      const at = placeNear(turn.projectId);
      const title = (turn.message ?? '').split('\n')[0]?.trim().slice(0, 120) || `New ${providerName(turn.provider)} agent`;
      const projectName = projects.find((p) => p.id === turn.projectId)?.name;
      if (turn.sessionId) {
        Lref.current.change(
          (l) => {
            const id = agentNodeId(turn.provider, turn.sessionId!);
            const prev = l.nodes[id];
            if (prev?.hidden) return l;
            return { ...l, nodes: { ...l.nodes, [id]: { ...(prev ?? {}), x: prev?.x ?? at.x, y: prev?.y ?? at.y, pinned: true, label: title } } };
          },
          { now: true },
        );
        setDeskKey(`${turn.provider}:${turn.sessionId}`);
        void Lref.current.flush().then(reload);
        return;
      }
      setGhosts((g) => [...g, { id: `ghost:${turn.id}`, turnId: turn.id, provider: turn.provider, title, ...(projectName ? { projectName } : {}), at }]);
    },
    [placeNear, projects, reload, setDeskKey],
  );
  // follow each starting turn (reads only); the card becomes the real session once its id is known, or goes if it fails
  useEffect(() => {
    const waiting = ghosts.filter((g) => !g.error);
    if (!waiting.length) return;
    let alive = true;
    const t = window.setInterval(async () => {
      for (const g of waiting) {
        try {
          const turn = await api.agentTurn(g.turnId);
          if (!alive) return;
          if (turn.sessionId) {
            const id = agentNodeId(turn.provider, turn.sessionId);
            Lref.current.change(
              (l) => {
                const prev = l.nodes[id];
                // removed from the canvas while it was starting: it stays removed; already placed: it stays where it is
                if (prev?.hidden) return l;
                return { ...l, nodes: { ...l.nodes, [id]: { ...(prev ?? {}), x: prev?.x ?? g.at.x, y: prev?.y ?? g.at.y, pinned: true, label: g.title } } };
              },
              { now: true },
            );
            setGhosts((list) => list.filter((x) => x.id !== g.id));
            setDeskKey(`${turn.provider}:${turn.sessionId}`);
            void Lref.current.flush().then(reload);
          } else if (turn.state !== 'running') {
            setGhosts((list) => list.map((x) => (x.id === g.id ? { ...x, error: turn.error ?? 'it ended before its conversation was ready' } : x)));
            toast(`The new ${providerName(turn.provider)} agent did not start: ${turn.error ?? 'it ended before its conversation was ready'}. Nothing was retried.`, 'danger');
            window.setTimeout(() => setGhosts((list) => list.filter((x) => x.id !== g.id)), 6000);
          }
        } catch {
          // keep following; a failed read changes nothing
        }
      }
    }, 1200);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [ghosts, reload, setDeskKey, toast]);

  // ---------------------------------------------------------------- "Canvas" buttons elsewhere: focus a card, adding it if needed
  const handled = useRef(0);
  useEffect(() => {
    if (!request.focus || handled.current === request.seq || !current || !layout) return;
    const id = request.focus;
    if (rf.getNode(id)) {
      handled.current = request.seq;
      window.setTimeout(() => focusNode(id), 60);
      return;
    }
    const key = sessionKeyOf(id);
    if (!key) {
      handled.current = request.seq;
      return;
    }
    handled.current = request.seq;
    void (async () => {
      try {
        const [provider, sessionId = ''] = key.split(/:(.*)/s) as ['claude' | 'codex', string];
        const r = await api.agent(provider, sessionId);
        await pin(id, r.agent.title, r.agent.projectId);
        window.setTimeout(() => focusNode(id), 400);
      } catch (e) {
        toast(errText(e), 'warn');
      }
    })();
  }, [request, current, layout, rf, focusNode, pin, toast]);

  // ---------------------------------------------------------------- actions
  const confirmRemove = async (title: string, message: string, label: string) => (await ask({ title, message, confirmLabel: label, danger: true })).ok;
  const relationErr = (e: unknown) => {
    const err = e as ApiError;
    toast(err.status === 409 ? `${err.message} The canvas has been refreshed.` : errText(e), err.status === 409 ? 'warn' : 'danger');
    reload();
  };
  const keyOf = (nodeId: string) => sessionKeyOf(nodeId) ?? '';

  const edgeActions: EdgeActions = {
    unlinkProject: async (e) => {
      setPop(undefined);
      if (!current || !e.associationId) return;
      if (!(await confirmRemove('Unlink this project?', `${titleOf(current, e.source)} will no longer be shown under ${titleOf(current, e.target)} by hand. The conversation, its folder and the project it works in don't change.`, 'Unlink project'))) return;
      try {
        await api.canvasUnassociate(e.associationId, current.relationsRev);
        toast('Project link removed. Nothing about the conversation changed.', 'ok');
        reload();
      } catch (err) {
        relationErr(err);
      }
    },
    setRole: async (e, role) => {
      if (!current || !e.projectId) return;
      try {
        await api.canvasAssociate({ projectId: e.projectId, sessionKey: keyOf(e.source), role, knownRev: current.relationsRev });
        setPop(undefined);
        reload();
      } catch (err) {
        relationErr(err);
      }
    },
    removeLink: async (e) => {
      setPop(undefined);
      if (!current || !e.linkId) return;
      if (!(await confirmRemove('Remove this collaboration link?', 'Only the saved link goes. Handoffs already prepared or sent between the two stay as they are.', 'Remove link'))) return;
      try {
        await api.canvasUnlink(e.linkId, current.relationsRev);
        toast('Collaboration link removed. Nothing was sent or cancelled.', 'ok');
        reload();
      } catch (err) {
        relationErr(err);
      }
    },
    handoff: (e, mode) => {
      setPop(undefined);
      setModal({ kind: 'handoff', ...(e.projectId ? { projectId: e.projectId } : {}), sourceKey: keyOf(e.source), targetKey: keyOf(e.target), mode });
    },
    cancelDispatch: async (id) => {
      setPop(undefined);
      if (!(await confirmCancelPending())) return;
      try {
        await api.dispatchCancel(id);
        toast('Cancelled. Nothing was sent.', 'ok');
        bumpOrch();
      } catch (err) {
        toast(errText(err), 'danger');
        reload();
      }
    },
    confirmDispatch: async (id) => {
      setPop(undefined);
      try {
        const rec = await api.dispatch(id);
        const done = await confirmDispatch(rec);
        if (done) toast(done.state === 'approved' || done.state === 'dispatching' || done.state === 'acknowledged' ? 'Confirmed. The outbox sends it once.' : `Now ${done.state}.`, 'ok');
      } catch (err) {
        toast(errText(err), 'danger');
      } finally {
        bumpOrch();
      }
    },
    history: (e) => {
      setPop(undefined);
      setHistory(e);
    },
    openDesk: (nodeId) => {
      setPop(undefined);
      openDesk(nodeId);
    },
    openProject: (projectId) => {
      setPop(undefined);
      openProject(projectId);
    },
    acknowledge: async (key) => {
      try {
        await api.attentionMark(key, 'acknowledged');
        setPop(undefined);
        reload();
      } catch (err) {
        toast(errText(err), 'danger');
      }
    },
  };

  const menuItems = (id: string): Array<MenuItem | 'sep'> => {
    if (!current || !layout) return [];
    const pinned = !!layout.nodes[id]?.pinned;
    const pinItem: MenuItem = { label: pinned ? 'Unpin from this canvas' : 'Pin to this canvas', hint: pinned ? 'It shows only while relevant' : 'It stays here even when quiet', onSelect: () => L.change((l) => ({ ...l, nodes: { ...l.nodes, [id]: { ...(l.nodes[id] ?? rf.getNode(id)?.position ?? { x: 0, y: 0 }), pinned: !pinned } } }), { undoable: true }) };
    const remove: MenuItem = { label: 'Remove from canvas', hint: 'Only the card goes; nothing is stopped or deleted', onSelect: () => removeFromCanvas(id) };
    if (kindOf(id) === 'project') {
      const pid = id.slice('project:'.length);
      return [{ label: 'Open project', onSelect: () => openProject(pid) }, ...(scope === id ? [] : [{ label: "Open this project's canvas", onSelect: () => openCanvas(id) }]), 'sep', pinItem, remove];
    }
    const a = current.agents.find((x) => x.nodeId === id);
    if (!a) return [];
    if (a.unavailable)
      return [
        { label: 'Find a replacement…', hint: 'Search for it; nothing is replaced automatically', onSelect: () => setDrawer({ q: a.title }) },
        { label: 'Copy conversation ID', onSelect: () => void navigator.clipboard?.writeText(a.sessionId).then(() => toast('Conversation ID copied.', 'ok')) },
        'sep',
        remove,
      ];
    const orchOff = current.orchestration.enabled ? undefined : `Handoffs are off: ${current.orchestration.disabledReason ?? ''}`;
    // the map to open: where its newest observed activity was, else its own project
    const where = a.activity?.projectId ?? a.primaryProjectId ?? a.memberships[0]?.projectId;
    return [
      ...(hosted
        ? [{ label: 'Open the conversation', hint: 'Beside the Canvas', onSelect: () => openDesk(id) }]
        : [
            { label: 'Open in the desk', onSelect: () => openDesk(id) },
            { label: 'Open in Agents', onSelect: () => openAgents(null, a.key) },
          ]),
      // opens a Live Activity panel: not offered while that module is off, where it would only say so
      ...(moduleOn('activity')
        ? [
            {
              label: hosted ? 'Show its activity' : 'Show activity on map',
              hint: hosted ? 'In a Live Activity panel; nothing is sent' : 'Command’s map with what this agent was observed doing; nothing is sent',
              onSelect: () => openLiveActivity({ ...(where ? { projectId: where } : {}), session: a.key }),
            },
          ]
        : []),
      'sep',
      { label: 'Connect to…', hint: 'A project or another agent; saving sends nothing', onSelect: () => setConnect({ source: id }) },
      { label: 'Request a review…', hint: 'Nothing is sent until you confirm', ...(orchOff ? { disabled: orchOff } : {}), onSelect: () => setModal({ kind: 'handoff', ...(a.primaryProjectId ? { projectId: a.primaryProjectId } : {}), sourceKey: a.key, mode: 'review' }) },
      { label: 'Hand off…', hint: 'Nothing is sent until you confirm', ...(orchOff ? { disabled: orchOff } : {}), onSelect: () => setModal({ kind: 'handoff', ...(a.primaryProjectId ? { projectId: a.primaryProjectId } : {}), sourceKey: a.key, mode: 'handoff' }) },
      ...(a.ownedTurnId
        ? [
            {
              label: 'Stop the reply started here',
              hint: 'Only the reply started here. The conversation stays',
              danger: true,
              onSelect: async () => {
                if (!(await confirmRemove('Stop this reply?', 'Stops the reply the app is running in this conversation. The conversation and its history stay. Conversations started elsewhere can\'t be stopped from here.', 'Stop turn'))) return;
                try {
                  await api.agentStop(a.ownedTurnId!);
                  toast('Turn stopped.', 'ok');
                  reload();
                } catch (err) {
                  toast(errText(err), 'danger');
                }
              },
            } satisfies MenuItem,
          ]
        : []),
      'sep',
      pinItem,
      remove,
    ];
  };

  const actions = useMemo<CardActions>(
    () => ({
      openDesk,
      openMenu: (id, at) => setMenu({ id, at }),
      openProject,
      focusAgent: (key) => {
        const id = `agent:${key.toLowerCase()}`;
        if (!focusNode(id)) openAgents(null, key);
      },
      hosted,
    }),
    [openDesk, openProject, focusNode, openAgents, hosted],
  );

  const onAdd = async (c: CanvasCandidate) => {
    if (shownIds.has(c.nodeId)) {
      setDrawer(undefined);
      focusNode(c.nodeId);
      return;
    }
    await pin(c.nodeId, c.title, c.primaryProjectId);
    toast(`Added ${c.title.slice(0, 50)}. Nothing was started, resumed or sent.`, 'ok');
    setDrawer(undefined);
    window.setTimeout(() => focusNode(c.nodeId), 500);
  };

  const arrange = async () => {
    if (!layout) return;
    try {
      const fresh = await api.canvas(scope, { fresh: true });
      L.change(
        (l) => {
          const next = { ...l.nodes };
          for (const [id, p] of Object.entries(fresh.seeds)) if (shownIds.has(id)) next[id] = { ...(next[id] ?? {}), x: p.x, y: p.y };
          return { ...l, nodes: next };
        },
        { undoable: true },
      );
      window.setTimeout(() => void rf.fitView({ padding: 0.18, maxZoom: 1, duration: reducedMotion() ? 0 : 300 }), 80);
      setNotice({ text: 'Arranged around each project. Undo puts the cards back.', undo: () => L.undo() });
    } catch (e) {
      toast(errText(e), 'danger');
    }
  };

  const resetLayout = async () => {
    if (!layout) return;
    if (!(await confirmRemove('Reset this canvas?', 'Forgets the layout, pins and removed cards of this canvas only. Conversations, links and handoffs aren\'t touched.', 'Reset canvas'))) return;
    try {
      const fresh = await api.canvasResetLayout(scope, layout.rev);
      L.adopt(fresh);
      applied.current = undefined;
      reload();
    } catch (e) {
      const err = e as ApiError;
      toast(err.status === 409 ? 'The layout changed in another window; look again before resetting.' : errText(e), 'warn');
      reload();
    }
  };

  const exportCanvas = async () => {
    try {
      const data = await api.canvasExport();
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `agentic-os-canvas-${data.exportedAt.slice(0, 10)}.json`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (e) {
      toast(errText(e), 'danger');
    }
  };
  const importCanvas = async (file: File) => {
    let data: unknown;
    try {
      data = JSON.parse(await file.text());
    } catch {
      return toast('That file isn\'t a canvas layout file.', 'danger');
    }
    const ok = await ask({ title: 'Import this canvas?', message: 'Layouts for the same canvases are replaced, and links whose projects and sessions exist here are added. Copies of the current files are kept first. Nothing is started, resumed, sent or approved.', confirmLabel: 'Import' });
    if (!ok.ok) return;
    try {
      const r = await api.canvasImport(data);
      toast(`Imported ${r.scopes} layout${r.scopes === 1 ? '' : 's'}, ${r.associations} project link${r.associations === 1 ? '' : 's'} and ${r.links} collaboration link${r.links === 1 ? '' : 's'}${r.skipped.length ? `; ${r.skipped.length} skipped` : ''}. Nothing was started or sent.`, r.skipped.length ? 'warn' : 'ok');
      applied.current = undefined;
      reload();
    } catch (e) {
      toast(errText(e), 'danger');
    }
  };

  // keyboard: Ctrl+Z undoes a layout change; Enter on a focused card opens it; Escape clears the selection
  const onKeyDown = (e: React.KeyboardEvent) => {
    const t = e.target as HTMLElement;
    const typing = t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable;
    if (typing || modal) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      L.undo();
      return;
    }
    if (e.key === 'Enter') {
      const id = t.closest('.react-flow__node')?.getAttribute('data-id');
      if (id && kindOf(id) !== 'ghost' && id !== 'attention') {
        e.preventDefault();
        openDesk(id);
      }
    }
    if (e.key === 'Escape') setNodes((nds) => nds.map((n) => (n.selected ? { ...n, selected: false } : n)));
  };

  const onConnectEnd = useCallback(
    (_e: MouseEvent | TouchEvent, state: FinalConnectionState) => {
      setConnecting(undefined);
      if (!state.isValid && state.toNode && state.fromNode) toast(connectionProblem(current, state.fromNode.id, state.toNode.id) ?? 'That line cannot be drawn.', 'warn');
    },
    [current, toast],
  );
  const onConnect = useCallback((c: Connection) => {
    if (!c.source || !c.target) return;
    const { agent, other } = orient(c.source, c.target);
    setConnect({ source: agent, target: other });
  }, []);

  // ---------------------------------------------------------------- render
  const status = L.status;
  const busyLabel = status === 'saving' ? 'Saving…' : status === 'unsaved' ? 'Unsaved changes' : status === 'failed' ? 'Not saved' : status === 'conflict' ? 'Changed elsewhere' : status === 'read-only' ? 'Layout read-only' : 'Saved';
  const zoom = Math.round((rf.getViewport?.().zoom ?? 1) * 100);
  const empty = current && !current.agents.length && !current.projects.length;
  const deskAgent = desk.agent;

  return (
    <div className={`cv-root${hosted ? ' hosted' : ''}`} onKeyDown={onKeyDown}>
      <div className="cv-stage" ref={wrapRef}>
        {/* ---------------- toolbar ---------------- */}
        <div className="cv-toolbar" role="toolbar" aria-label="Canvas controls">
          {hosted ? null : (
            <select className="select cv-scope" value={scope} onChange={(e) => openCanvas(e.target.value)} aria-label="Canvas scope">
              <option value="all">All projects</option>
              {projects.map((p) => (
                <option key={p.id} value={`project:${p.id}`}>
                  {p.name}
                </option>
              ))}
            </select>
          )}
          <div className="cv-search">
            <Search size={13} aria-hidden />
            <input
              className="input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && current) {
                  const hit = current.agents.find((a) => matches(a.title)) ?? current.projects.find((p) => matches(p.name));
                  if (hit) focusNode(hit.nodeId);
                }
                if (e.key === 'Escape') setQuery('');
              }}
              placeholder="Find a card"
              aria-label="Find a card on the canvas"
            />
            {query ? (
              <button className="cv-mini icon" onClick={() => setQuery('')} aria-label="Clear">
                <X size={12} />
              </button>
            ) : null}
          </div>
          <button className="btn primary sm" onClick={() => setDrawer({})}>
            <Plus size={13} /> Add conversation
          </button>
          <span className="grow" />
          <div className="cv-tools" role="group" aria-label="View">
            <button className="cv-tool" onClick={() => void rf.zoomOut({ duration: reducedMotion() ? 0 : 160 })} aria-label="Zoom out" title="Zoom out" disabled={listMode}>
              <Minus size={14} />
            </button>
            <button className="cv-tool cv-zoom" onClick={() => void rf.zoomTo(1, { duration: reducedMotion() ? 0 : 160 })} title="Zoom to 100%" disabled={listMode}>
              {zoom}%
            </button>
            <button className="cv-tool" onClick={() => void rf.zoomIn({ duration: reducedMotion() ? 0 : 160 })} aria-label="Zoom in" title="Zoom in" disabled={listMode}>
              <Plus size={14} />
            </button>
            <button className="cv-tool" onClick={() => void rf.fitView({ padding: 0.18, maxZoom: 1, duration: reducedMotion() ? 0 : 300 })} aria-label="Fit everything in view" title="Fit view" disabled={listMode}>
              <Maximize2 size={14} />
            </button>
          </div>
          <div className="cv-tools" role="group" aria-label="Layout">
            <button className="cv-tool" aria-pressed={!!layout?.locked} onClick={() => L.change((l) => ({ ...l, locked: !l.locked }))} title={layout?.locked ? 'Layout locked: cards can\'t be moved' : 'Lock the layout'} aria-label="Lock layout">
              {layout?.locked ? <Lock size={14} /> : <LockOpen size={14} />}
            </button>
            <button className="cv-tool" aria-pressed={!!layout?.snap} onClick={() => L.change((l) => ({ ...l, snap: !l.snap }))} title="Snap cards to the dot grid" aria-label="Snap to grid">
              <Grid3X3 size={14} />
            </button>
            <button className="cv-tool" onClick={() => void arrange()} title="Arrange around each project (undoable)" aria-label="Arrange" disabled={listMode || !!layout?.locked}>
              <LayoutGrid size={14} />
            </button>
            <button className="cv-tool" onClick={() => L.undo()} disabled={!L.canUndo} title="Undo the last layout change (Ctrl+Z)" aria-label="Undo layout change">
              <Undo2 size={14} />
            </button>
          </div>
          <div className="cv-tools" role="group" aria-label="Show">
            <button
              className="cv-tool"
              aria-pressed={listMode}
              onClick={() => {
                setListMode(!listMode);
                writeSession('aos.canvas.list', listMode ? undefined : '1');
              }}
              title="Show as a list"
              aria-label="List view"
            >
              <List size={14} />
            </button>
            <button className="cv-tool" onClick={(e) => setLegend({ x: e.clientX - 280, y: e.clientY + 14 })} title="What the lines mean" aria-label="Legend">
              <HelpCircle size={14} />
            </button>
            <button className="cv-tool" onClick={(e) => setMore({ x: e.clientX - 220, y: e.clientY + 14 })} title="More" aria-label="More canvas actions" aria-haspopup="menu">
              <MoreHorizontal size={14} />
            </button>
          </div>
        </div>

        {/* ---------------- banners ---------------- */}
        <div className="cv-banners" aria-live="polite">
          {loadErr ? (
            <div className="cv-banner danger">
              <WifiOff size={13} /> Cannot reach the local service ({loadErr}).{view ? ` Showing the picture from ${relTime(view.checkedAt)}.` : ''}{' '}
              <button className="cv-link" onClick={reload}>
                Retry
              </button>
            </div>
          ) : null}
          {current && !current.orchestration.enabled ? (
            <div className="cv-banner warn">
              <AlertTriangle size={13} /> Handoffs are off: {current.orchestration.disabledReason}. You can still arrange cards, save links and talk to agents.
            </div>
          ) : null}
          {current?.layoutReadOnly ? <div className="cv-banner warn">{current.layoutReadOnly}</div> : null}
          {status === 'conflict' ? (
            <div className="cv-banner warn">
              This canvas was rearranged in another window{L.restored ? ' since your unsaved changes were made' : ''}.{' '}
              <button className="cv-link" onClick={() => L.resolve('theirs')}>
                Use the saved layout
              </button>{' '}
              <button className="cv-link" onClick={() => L.resolve('mine')}>
                Keep this window's
              </button>
            </div>
          ) : null}
          {status === 'failed' ? (
            <div className="cv-banner danger">
              The layout was not saved ({L.error}). Your changes are kept in this window.{' '}
              <button className="cv-link" onClick={L.retry}>
                Try again
              </button>
            </div>
          ) : null}
        </div>

        {/* ---------------- the workspace ---------------- */}
        <CardActionsContext.Provider value={actions}>
          {listMode && current ? (
            <CanvasList view={current} projects={projectList} onOpenDesk={openDesk} onMenu={(id, at) => setMenu({ id, at })} onEdge={(e, at) => setPop({ edge: e, at })} />
          ) : (
            <div className={`cv-flow ${connecting ? 'is-connecting' : ''}`} aria-label="Canvas workspace">
              <ReactFlow<CanvasNode, CanvasEdgeType>
                nodes={nodes}
                edges={edges}
                nodeTypes={nodeTypes}
                edgeTypes={edgeTypes}
                onNodesChange={onNodesChange}
                onNodeDragStop={(_e, node, dragged) => {
                  const moved = (dragged?.length ? dragged : [node]).filter((n) => kindOf(n.id) !== 'ghost');
                  if (!moved.length) return;
                  L.change(
                    (l: LocalLayout) => {
                      const next = { ...l.nodes };
                      for (const n of moved) next[n.id] = { ...(next[n.id] ?? {}), x: n.position.x, y: n.position.y };
                      return { ...l, nodes: next };
                    },
                    { undoable: true },
                  );
                }}
                onNodeContextMenu={(e, node) => {
                  if (node.type === 'agent' || node.type === 'project') {
                    e.preventDefault();
                    setMenu({ id: node.id, at: { x: e.clientX, y: e.clientY } });
                  }
                }}
                onEdgeClick={(e, edge) => {
                  const ce = current?.edges.find((x) => x.id === edge.id);
                  if (ce) setPop({ edge: ce, at: { x: e.clientX, y: e.clientY } });
                }}
                onConnectStart={(_e, p) => setConnecting(p.nodeId ?? undefined)}
                onConnectEnd={onConnectEnd}
                onConnect={onConnect}
                isValidConnection={(c) => !connectionProblem(current, c.source, c.target)}
                onMoveEnd={onMoveEnd}
                connectionMode={ConnectionMode.Loose}
                connectionRadius={34}
                nodesDraggable={!layout?.locked}
                snapToGrid={!!layout?.snap}
                snapGrid={SNAP}
                deleteKeyCode={null}
                selectionKeyCode={null}
                multiSelectionKeyCode="Shift"
                minZoom={0.1}
                maxZoom={2.5}
                nodeDragThreshold={4}
                onlyRenderVisibleElements={nodes.length > 160}
                proOptions={{ hideAttribution: true }}
                colorMode="dark"
                noWheelClassName="nowheel"
                noPanClassName="nopan"
                noDragClassName="nodrag"
                ariaLabelConfig={{ 'node.a11yDescription.default': hosted ? 'Press Enter to open its conversation beside the Canvas. Arrow keys move it.' : 'Press Enter to open this card in the desk. Arrow keys move it.' }}
              >
                {/* the dots in the theme's veil (React Flow puts the colour in a CSS property, so it follows a theme change) */}
                <Background variant={BackgroundVariant.Dots} gap={SNAP[0]} size={1.3} color="rgb(var(--th-veil-rgb, 255 255 255) / 0.16)" />
              </ReactFlow>
              {!current && !loadErr ? <div className="cv-overlay pulse">Loading the canvas…</div> : null}
              {empty ? (
                <div className="cv-overlay">
                  <div className="cv-empty">
                    <BookOpen size={18} />
                    <h3>Nothing on this canvas yet</h3>
                    <p>Add a conversation or start a new agent. Cards you add stay here, and nothing starts or sends until you do it.</p>
                    <button className="btn primary" onClick={() => setDrawer({})}>
                      <Plus size={13} /> Add conversation
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          )}
        </CardActionsContext.Provider>

        {/* ---------------- status line ---------------- */}
        <div className="cv-status" aria-live="polite">
          <span className={`cv-save s-${status}`}>{busyLabel}</span>
          {current ? <span title={current.checkedAt}>Checked {relTime(current.checkedAt)}</span> : null}
          {current?.partial.length ? (
            <span className="cv-partial" title={current.partial.join('\n')}>
              <AlertTriangle size={11} /> Partial: {current.partial.length} source{current.partial.length === 1 ? '' : 's'} unread
            </span>
          ) : null}
          {current?.omitted ? (
            <button className="cv-link" onClick={() => setDrawer({})}>
              +{current.omitted} more in Add conversation
            </button>
          ) : null}
          {notice ? (
            <span className="cv-notice">
              {notice.text}{' '}
              {notice.undo ? (
                <button
                  className="cv-link"
                  onClick={() => {
                    notice.undo?.();
                    setNotice(undefined);
                  }}
                >
                  Undo
                </button>
              ) : null}
            </span>
          ) : null}
          <span className="grow" />
          <button className="cv-link" onClick={() => { manualRefresh.current = true; reload(); }} title="Read the canvas again now">
            <RefreshCw size={11} /> Refresh
          </button>
        </div>

        {drawer ? <AddAgentDrawer view={current} shown={shownIds} hidden={hiddenIds} onAdd={(c) => void onAdd(c)} onStartNew={() => setShowNew(true)} onClose={() => setDrawer(undefined)} initialQuery={drawer.q} /> : null}
      </div>

      {/* ---------------- the desk: the Agents view's own conversation ---------------- */}
      {deskKey ? (
        <>
          <div className="cv-splitter" role="separator" aria-orientation="vertical" aria-label="Resize the desk" tabIndex={0} onPointerDown={startResize} onKeyDown={resizeByKey} />
          <aside className="cv-desk" style={{ width: deskWidth }} aria-label="Agent desk">
            <div className="cv-desk-bar">
              <span className="cv-kicker">Desk</span>
              <span className="grow" />
              <button className="btn ghost sm" onClick={() => openAgents(null, deskKey)} title="Open this conversation in the Agents view">
                Open in Agents
              </button>
              {deskAgent && current && !current.agents.some((a) => a.key === deskAgent.key && shownIds.has(a.nodeId)) ? (
                <button className="btn ghost sm" onClick={() => void pin(agentNodeId(deskAgent.provider, deskAgent.sessionId), deskAgent.title, deskAgent.projectId)}>
                  Put on canvas
                </button>
              ) : null}
              <button className="cv-mini icon" onClick={() => setDeskKey(undefined)} aria-label="Close the desk">
                <X size={14} />
              </button>
            </div>
            <div className="cv-desk-body">
              {deskAgent ? (
                <Conversation
                  key={deskAgent.key}
                  agent={deskAgent}
                  docked
                  onChanged={() => {
                    desk.reload();
                    reload();
                  }}
                  onClose={() => setDeskKey(undefined)}
                  onSelect={(key) => {
                    // a new or forked session: the desk follows it and its card joins this canvas beside the first
                    setDeskKey(key);
                    const id = `agent:${key.toLowerCase()}`;
                    const from = deskAgent ? rf.getNode(agentNodeId(deskAgent.provider, deskAgent.sessionId)) : undefined;
                    const at = from ? freeSpot({ x: from.position.x + 360, y: from.position.y + 40 }) : placeNear(deskAgent?.projectId);
                    L.change((l) => ({ ...l, nodes: { ...l.nodes, [id]: { x: at.x, y: at.y, pinned: true } } }), { now: true });
                    void L.flush().then(reload);
                  }}
                />
              ) : desk.error ? (
                <div className="cv-desk-empty">
                  <p>{desk.error}</p>
                  <button className="btn sm" onClick={() => setDeskKey(undefined)}>
                    Close
                  </button>
                </div>
              ) : (
                <div className="cv-desk-empty pulse">Opening…</div>
              )}
            </div>
          </aside>
        </>
      ) : null}

      {/* ---------------- floating panels and dialogs ---------------- */}
      {menu && current ? <Menu at={menu.at} title={titleOf(current, menu.id)} items={menuItems(menu.id)} onClose={() => setMenu(undefined)} /> : null}
      {pop && current ? <EdgePopover view={current} edge={pop.edge} at={pop.at} onClose={() => setPop(undefined)} actions={edgeActions} /> : null}
      {legend ? <Legend at={legend} onClose={() => setLegend(undefined)} /> : null}
      {more ? (
        <Menu
          at={more}
          title="Canvas"
          onClose={() => setMore(undefined)}
          items={[
            { label: 'Export canvas…', hint: 'Layouts and links only', onSelect: () => void exportCanvas() },
            { label: 'Import canvas…', hint: 'Nothing is started or sent', onSelect: () => importRef.current?.click() },
            'sep',
            { label: 'Reset this canvas…', hint: 'Forget arrangement, pins and removed cards', danger: true, onSelect: () => void resetLayout() },
          ]}
        />
      ) : null}
      <input
        ref={importRef}
        type="file"
        accept="application/json,.json"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) void importCanvas(f);
        }}
      />
      {connect && current ? (
        <ConnectDialog
          view={current}
          source={connect.source}
          {...(connect.target ? { target: connect.target } : {})}
          onClose={() => setConnect(undefined)}
          onSaved={(then) => {
            setConnect(undefined);
            reload();
            if (then) setModal({ kind: 'handoff', projectId: then.projectId, sourceKey: then.sourceKey, targetKey: then.targetKey, mode: 'review' });
          }}
        />
      ) : null}
      {history && current ? <HistoryModal view={current} edge={history} onClose={() => setHistory(undefined)} /> : null}
      {showNew ? <NewAgentDialog draft={scopeProject ? { provider: 'claude', projectId: scopeProject, text: '' } : undefined} onClose={() => setShowNew(false)} onStarted={onStarted} /> : null}
    </div>
  );
}

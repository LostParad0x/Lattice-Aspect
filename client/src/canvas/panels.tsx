import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Check, Link2, Plus, Search, Sparkles, X } from 'lucide-react';
import type { CanvasAgent, CanvasCandidate, CanvasEdge, CanvasView, LinkKind } from '@shared/canvas';
import { api, type ApiError } from '../api';
import { useApp, useWs } from '../store';
import { LayerPortal, Modal, relTime } from '../components/ui';
import { OutboxList } from '../orchestration/OutboxList';
import { dock } from '../workspaces/dock';
import { KIND_LABEL, kindIcon } from '../orchestration/AttentionList';
import { OUTCOME_LABEL } from '../orchestration/confirm';
import { DISPATCH_STATE, LINK_LABEL, STATE_LABEL, connectionProblem, explainEdge, kindOf, linkProjects, providerName, titleOf } from './model';

/** A small panel at a point on screen: closes on Escape or a click elsewhere, and takes focus while open. */
type FloatingProps = { at: { x: number; y: number }; onClose: () => void; label: string; role?: 'dialog' | 'menu'; children: React.ReactNode; className?: string };

/** A popover at a point in the window: drawn in the window's top layer, so a docked panel never clips or shifts it. */
export function Floating(props: FloatingProps) {
  return (
    <LayerPortal>
      <FloatingBody {...props} />
    </LayerPortal>
  );
}

function FloatingBody({ at, onClose, label, role = 'dialog', children, className = '' }: FloatingProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: at.x, top: at.y });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const win = el.ownerDocument.defaultView ?? window;
    const left = Math.max(8, Math.min(at.x, win.innerWidth - r.width - 8));
    const top = Math.max(8, Math.min(at.y, win.innerHeight - r.height - 8));
    setPos({ left, top });
    el.querySelector<HTMLElement>('button:not([disabled]), select, input, [tabindex="0"]')?.focus();
  }, [at.x, at.y]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener('keydown', onKey, true);
    const t = window.setTimeout(() => window.addEventListener('pointerdown', onDown, true), 0);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', onDown, true);
      window.clearTimeout(t);
    };
  }, [onClose]);
  return (
    <div ref={ref} className={`cv-float ${className} nowheel nopan nodrag`} role={role} aria-label={label} style={{ left: pos.left, top: pos.top }}>
      {children}
    </div>
  );
}

export interface MenuItem {
  label: string;
  hint?: string;
  danger?: boolean;
  disabled?: string;
  onSelect: () => void;
}

export function Menu({ at, title, items, onClose }: { at: { x: number; y: number }; title: string; items: Array<MenuItem | 'sep'>; onClose: () => void }) {
  return (
    <Floating at={at} onClose={onClose} label={title} role="menu" className="cv-menu">
      <div className="cv-menu-title">{title}</div>
      {items.map((it, i) =>
        it === 'sep' ? (
          <div key={`s${i}`} className="cv-menu-sep" role="separator" />
        ) : (
          <button
            key={it.label}
            role="menuitem"
            className={`cv-menu-item ${it.danger ? 'danger' : ''}`}
            disabled={!!it.disabled}
            title={it.disabled ?? it.hint}
            onClick={() => {
              onClose();
              it.onSelect();
            }}
          >
            <span>{it.label}</span>
            {it.disabled ? <small>{it.disabled}</small> : it.hint ? <small>{it.hint}</small> : null}
          </button>
        ),
      )}
    </Floating>
  );
}

export interface EdgeActions {
  unlinkProject: (e: CanvasEdge) => void;
  setRole: (e: CanvasEdge, role: 'reviewer' | 'builder' | null) => void;
  removeLink: (e: CanvasEdge) => void;
  handoff: (e: CanvasEdge, mode: 'review' | 'handoff') => void;
  cancelDispatch: (id: string) => void;
  confirmDispatch: (id: string) => void;
  history: (e: CanvasEdge) => void;
  openDesk: (nodeId: string) => void;
  openProject: (projectId: string) => void;
  acknowledge: (key: string) => void;
}

/** What a line is: type, direction, scope, where it comes from and its status, with only the actions that fit it. */
export function EdgePopover({ view, edge, at, onClose, actions }: { view: CanvasView; edge: CanvasEdge; at: { x: number; y: number }; onClose: () => void; actions: EdgeActions }) {
  const ws = useWs();
  const projects = (ws?.projects ?? []).map((p) => ({ id: p.id, name: p.name }));
  const x = explainEdge(view, edge, projects);
  const orchOff = !view.orchestration.enabled;
  const dispatches = edge.type === 'dispatch' ? view.dispatches.filter((d) => edge.dispatchIds?.includes(d.id)) : [];
  const items = edge.type === 'attention' ? view.attention.filter((i) => edge.attentionKeys?.includes(i.key)) : [];
  return (
    <Floating at={at} onClose={onClose} label={x.kind} className="cv-pop">
      <div className="cv-pop-head">
        <span className={`cv-pop-kind t-${edge.type}`}>{x.kind}</span>
        <button className="cv-mini icon" onClick={onClose} aria-label="Close">
          <X size={13} />
        </button>
      </div>
      <dl className="cv-pop-facts">
        <dt>Direction</dt>
        <dd>{x.direction}</dd>
        <dt>Scope</dt>
        <dd>{x.scope}</dd>
        <dt>Source</dt>
        <dd>{x.source}</dd>
        <dt>Status</dt>
        <dd>{x.status}</dd>
      </dl>
      <p className="cv-pop-meaning">{x.meaning}</p>

      {edge.type === 'dispatch' ? (
        <ul className="cv-pop-list">
          {dispatches.slice(0, 6).map((d) => (
            <li key={d.id}>
              <div>
                <b>{DISPATCH_STATE[d.state]}</b> · {OUTCOME_LABEL[d.outcome]} · {relTime(d.updatedAt)}
              </div>
              {d.objective ? <div className="cv-pop-sub">{d.objective}</div> : null}
              {d.stateReason ? <div className="cv-pop-sub">{d.stateReason}</div> : null}
              <div className="cv-pop-row">
                {d.canApprove ? (
                  <button className="btn sm" disabled={orchOff} title={orchOff ? view.orchestration.disabledReason : undefined} onClick={() => actions.confirmDispatch(d.id)}>
                    Review and send…
                  </button>
                ) : null}
                {d.canCancel ? (
                  <button className="btn sm ghost danger" onClick={() => actions.cancelDispatch(d.id)}>
                    Cancel before it is sent
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      {edge.type === 'attention' ? (
        <ul className="cv-pop-list">
          {items.map((i) => (
            <li key={i.key}>
              <div className="cv-pop-attn">
                {kindIcon(i.kind, 12)} <b>{KIND_LABEL[i.kind]}</b> {i.confidence === 'inferred' ? <small>(a guess)</small> : null}
              </div>
              <div className="cv-pop-sub">{i.why}</div>
              <div className="cv-pop-row">
                <button className="btn sm ghost" onClick={() => actions.acknowledge(i.key)} title="Seen: stop counting it until something new happens">
                  Seen
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="cv-pop-actions">
        {edge.type === 'membership' && edge.basis === 'manual' ? (
          <>
            <label className="cv-pop-inline">
              Role
              <select className="select sm" value={edge.role ?? ''} onChange={(e) => actions.setRole(edge, (e.target.value || null) as 'reviewer' | 'builder' | null)}>
                <option value="">none</option>
                <option value="reviewer">reviewer</option>
                <option value="builder">builder</option>
              </select>
            </label>
            <button className="btn sm ghost danger" onClick={() => actions.unlinkProject(edge)}>
              Unlink project
            </button>
          </>
        ) : null}
        {edge.type === 'membership' ? (
          <button className="btn sm ghost" onClick={() => actions.openProject(edge.target.slice('project:'.length))}>
            Open project
          </button>
        ) : null}
        {edge.type === 'collaboration' ? (
          <>
            <button className="btn sm" disabled={orchOff} title={orchOff ? `Handoffs are off: ${view.orchestration.disabledReason ?? ''}` : 'Nothing is sent until you confirm'} onClick={() => actions.handoff(edge, 'review')}>
              Request a review…
            </button>
            <button className="btn sm ghost" disabled={orchOff} title={orchOff ? `Handoffs are off: ${view.orchestration.disabledReason ?? ''}` : 'Nothing is sent until you confirm'} onClick={() => actions.handoff(edge, 'handoff')}>
              Hand off…
            </button>
            <button className="btn sm ghost danger" onClick={() => actions.removeLink(edge)}>
              Remove collaboration link
            </button>
          </>
        ) : null}
        {edge.type === 'dispatch' ? (
          <button className="btn sm ghost" onClick={() => actions.history(edge)}>
            Open history
          </button>
        ) : null}
        {edge.type !== 'attention' && kindOf(edge.target) === 'agent' ? (
          <button className="btn sm ghost" onClick={() => actions.openDesk(edge.target)}>
            Open {titleOf(view, edge.target).slice(0, 24)}
          </button>
        ) : null}
      </div>
      {orchOff && (edge.type === 'collaboration' || edge.type === 'dispatch') ? <p className="cv-pop-note">Handoffs are off: {view.orchestration.disabledReason}. Saved links and history stay visible.</p> : null}
    </Floating>
  );
}

/**
 * Choose what a new line means. Agent → project: shown as taking part (optional role). Agent → agent: review with or
 * collaborate with, within one project. Saving sends nothing; "Save and request review" then opens the handoff dialog.
 */
export function ConnectDialog({ view, source, target: initialTarget, onClose, onSaved }: { view: CanvasView; source: string; target?: string; onClose: () => void; onSaved: (then?: { sourceKey: string; targetKey: string; projectId: string }) => void }) {
  const ws = useWs();
  const toast = useApp((s) => s.toast);
  const allProjects = useMemo(() => (ws?.projects ?? []).filter((p) => !p.archived).map((p) => ({ id: p.id, name: p.name })), [ws?.projects]);
  const [target, setTarget] = useState<string | undefined>(initialTarget);
  const [role, setRole] = useState<'' | 'reviewer' | 'builder'>('');
  const [kind, setKind] = useState<LinkKind>('review');
  const [busy, setBusy] = useState(false);
  const agent = view.agents.find((a) => a.nodeId === source);
  const targetAgent = target && kindOf(target) === 'agent' ? view.agents.find((a) => a.nodeId === target) : undefined;
  const targetProject = target && kindOf(target) === 'project' ? target.slice('project:'.length) : undefined;
  const options = useMemo(() => linkProjects(view, agent, targetAgent, allProjects), [view, agent, targetAgent, allProjects]);
  const [projectId, setProjectId] = useState<string | undefined>(undefined);
  const chosenProject = projectId ?? options[0]?.id;
  const problem = target ? connectionProblem(view, source, target) : undefined;
  const existing = targetProject ? agent?.memberships.find((m) => m.projectId === targetProject) : undefined;
  const pickable = useMemo(
    () => [
      ...view.agents.filter((a) => a.nodeId !== source && !a.unavailable).map((a) => ({ id: a.nodeId, label: `${providerName(a.provider)} · ${a.title}` })),
      ...allProjects.map((p) => ({ id: `project:${p.id}`, label: `Project · ${p.name}` })),
    ],
    [view.agents, allProjects, source],
  );

  if (!agent) return null;

  const save = async (thenReview: boolean) => {
    if (!target || problem) return;
    setBusy(true);
    try {
      if (targetProject) {
        const r = await api.canvasAssociate({ projectId: targetProject, sessionKey: agent.key, role: role || null, knownRev: view.relationsRev });
        const name = allProjects.find((p) => p.id === targetProject)?.name ?? targetProject;
        toast(r.created ? `${agent.title.slice(0, 40)} is shown under ${name}. Its folder, access and instructions are unchanged.` : `${agent.title.slice(0, 40)} was already shown under ${name}${role ? `; role set to ${role}` : ''}.`, 'ok');
        onSaved();
      } else if (targetAgent && chosenProject) {
        const r = await api.canvasLink({ projectId: chosenProject, sourceKey: agent.key, targetKey: targetAgent.key, kind, knownRev: view.relationsRev });
        toast(r.created ? `Saved: ${agent.title.slice(0, 30)} ${LINK_LABEL[kind]} ${targetAgent.title.slice(0, 30)}. Nothing was sent.` : 'That link already exists.', 'ok');
        onSaved(thenReview ? { sourceKey: agent.key, targetKey: targetAgent.key, projectId: chosenProject } : undefined);
      }
    } catch (e) {
      const err = e as ApiError;
      toast(err.status === 409 ? `${err.message} The canvas has been refreshed.` : err.message, err.status === 409 ? 'warn' : 'danger');
      if (err.status === 409) onSaved();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={<span>Connect {agent.title.slice(0, 48)}</span>}
      onClose={onClose}
      size="narrow"
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          {targetAgent ? (
            <button className="btn ghost" disabled={busy || !!problem || !chosenProject || !view.orchestration.enabled} title={view.orchestration.enabled ? 'Save the link, then request a review (nothing is sent until you confirm there)' : `Handoffs are off: ${view.orchestration.disabledReason ?? ''}`} onClick={() => void save(true)}>
              Save and request a review…
            </button>
          ) : null}
          <button className="btn primary" disabled={busy || !target || !!problem || (!!targetAgent && !chosenProject)} onClick={() => void save(false)}>
            {targetProject ? (existing ? 'Update' : 'Show under project') : 'Save link'}
          </button>
        </>
      }
    >
      <div className="cv-connect">
        <label className="field">
          <span>To</span>
          <select className="select" value={target ?? ''} onChange={(e) => setTarget(e.target.value || undefined)} autoFocus={!initialTarget}>
            <option value="">Choose an agent or a project…</option>
            {pickable.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
        {problem ? <p className="cv-warn">{problem}</p> : null}
        {targetProject && !problem ? (
          <>
            <p className="cv-explain">
              {existing?.basis === 'observed' ? 'It already works in this project (observed). A role here is a suggestion only.' : 'Shows this agent as taking part in the project. It changes nothing about the conversation: not its folder, working copy, access or instructions, and a handoff to it still belongs to its own project.'}
            </p>
            <label className="field">
              <span>Role (optional)</span>
              <select className="select" value={role} onChange={(e) => setRole(e.target.value as '' | 'reviewer' | 'builder')}>
                <option value="">none</option>
                <option value="reviewer">reviewer</option>
                <option value="builder">builder</option>
              </select>
            </label>
          </>
        ) : null}
        {targetAgent && !problem ? (
          <>
            <fieldset className="cv-kinds">
              <legend>Kind</legend>
              <label>
                <input type="radio" name="cv-kind" checked={kind === 'review'} onChange={() => setKind('review')} /> Review with
              </label>
              <label>
                <input type="radio" name="cv-kind" checked={kind === 'collaborate'} onChange={() => setKind('collaborate')} /> Collaborate with
              </label>
            </fieldset>
            <label className="field">
              <span>Project</span>
              <select className="select" value={chosenProject ?? ''} onChange={(e) => setProjectId(e.target.value)}>
                {options.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.shared ? ' (both)' : ''}
                  </option>
                ))}
              </select>
            </label>
            <p className="cv-explain">A saved link sends nothing and grants nothing. It offers "Request a review" and "Hand off"; nothing goes out until you confirm there.</p>
          </>
        ) : null}
      </div>
    </Modal>
  );
}

/**
 * Add an agent: an existing conversation (searched from the sessions Agentic OS already discovered; adding reads its
 * details only), or a new one through the usual New agent dialog.
 */
export function AddAgentDrawer({ view, shown, hidden, onAdd, onStartNew, onClose, initialQuery = '' }: { view?: CanvasView; shown: Set<string>; hidden: Set<string>; onAdd: (c: CanvasCandidate) => void; onStartNew: () => void; onClose: () => void; initialQuery?: string }) {
  const ws = useWs();
  const [q, setQ] = useState(initialQuery);
  const [list, setList] = useState<CanvasCandidate[] | undefined>();
  const [err, setErr] = useState<string | undefined>();
  const projectName = (id?: string) => (id ? (ws?.projects.find((p) => p.id === id)?.name ?? '') : '');
  useEffect(() => {
    let alive = true;
    const t = window.setTimeout(async () => {
      try {
        const r = await api.canvasCandidates(q);
        if (alive) {
          setList(r.candidates);
          setErr(undefined);
        }
      } catch (e) {
        if (alive) setErr((e as Error).message);
      }
    }, 220);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [q]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  // In the workspace, a new agent starts in the one New agent panel (2026-11-03); the older view keeps its own dialog.
  const startNew = () => {
    if (!dock.api) return onStartNew();
    const scoped = view?.scope.startsWith('project:') ? view.scope.slice('project:'.length) : undefined;
    dock.open('new-managed', scoped ? { projectId: scoped } : {});
    onClose();
  };
  return (
    <aside className="cv-drawer nowheel nopan nodrag" aria-label="Put a conversation on the canvas">
      <div className="cv-drawer-head">
        <h2>Put conversation on canvas</h2>
        <button className="cv-mini icon" onClick={onClose} aria-label="Close">
          <X size={14} />
        </button>
      </div>
      <button className="btn primary cv-start" onClick={startNew}>
        <Sparkles size={14} /> Start a new agent…
      </button>
      <div className="cv-drawer-search">
        <Search size={13} aria-hidden />
        <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search conversations or projects, or paste a conversation ID" aria-label="Search existing conversations" autoFocus />
      </div>
      <p className="cv-drawer-note">Adding a conversation shows its card here. Nothing is started, resumed or sent.</p>
      {err ? <p className="cv-warn">{err}</p> : null}
      <ul className="cv-cands">
        {(list ?? []).map((c) => {
          const on = shown.has(c.nodeId);
          const removed = hidden.has(c.nodeId);
          return (
            <li key={c.key} className={`cv-cand ${on ? 'on' : ''}`}>
              <span className={`cv-prov p-${c.provider}`}>{providerName(c.provider)}</span>
              <span className="cv-cand-main">
                <span className="cv-cand-title">{c.title}</span>
                <span className="cv-cand-meta">
                  {STATE_LABEL[c.state]}
                  {c.primaryProjectId ? ` · ${projectName(c.primaryProjectId)}` : ''}
                  {c.lastActivityAt ? ` · ${relTime(c.lastActivityAt)}` : ''}
                  {c.app ? ' · in its desktop app' : ''}
                  {c.aged ? ' · older than the recent list' : ''}
                  {removed ? ' · removed from this canvas' : ''}
                </span>
              </span>
              <button className="btn sm" onClick={() => onAdd(c)} aria-label={`${on ? 'Show' : removed ? 'Add back' : 'Add'} ${c.title}`}>
                {on ? (
                  <>
                    <ArrowRight size={12} /> Show
                  </>
                ) : (
                  <>
                    <Plus size={12} /> {removed ? 'Add back' : 'Add'}
                  </>
                )}
              </button>
            </li>
          );
        })}
        {list && !list.length ? <li className="cv-drawer-note">No conversations match.</li> : null}
        {!list && !err ? <li className="cv-drawer-note pulse">Looking…</li> : null}
      </ul>
      {view?.omitted ? <p className="cv-drawer-note">{view.omitted} relevant agents are not on the canvas to keep it readable; they are in this list.</p> : null}
    </aside>
  );
}

/** Every handoff between a pair, from the outbox list (the full entries, with their own actions). */
export function HistoryModal({ view, edge, onClose }: { view: CanvasView; edge: CanvasEdge; onClose: () => void }) {
  const target = view.agents.find((a) => a.nodeId === edge.target);
  return (
    <Modal title={`Reviews and handoffs: ${titleOf(view, edge.source)} → ${titleOf(view, edge.target)}`} onClose={onClose} size="wide">
      <OutboxList session={target?.key} empty="No review requests or handoffs to this conversation." />
    </Modal>
  );
}

/** The plain-language legend: what each kind of line means. */
export function Legend({ onClose, at }: { onClose: () => void; at: { x: number; y: number } }) {
  return (
    <Floating at={at} onClose={onClose} label="What the lines mean" className="cv-pop cv-legend">
      <div className="cv-pop-head">
        <span className="cv-pop-kind">What the lines mean</span>
        <button className="cv-mini icon" onClick={onClose} aria-label="Close">
          <X size={13} />
        </button>
      </div>
      <ul className="cv-legend-list">
        <li>
          <svg width="40" height="10" aria-hidden>
            <line x1="0" y1="5" x2="40" y2="5" className="cv-edge t-membership b-observed" />
          </svg>
          Works in the project (observed from its folder or files)
        </li>
        <li>
          <svg width="40" height="10" aria-hidden>
            <line x1="0" y1="5" x2="40" y2="5" className="cv-edge t-membership b-manual" />
          </svg>
          Shown under the project by you (changes nothing about the conversation)
        </li>
        <li>
          <svg width="40" height="10" aria-hidden>
            <line x1="0" y1="5" x2="40" y2="5" className="cv-edge t-collaboration" />
          </svg>
          Saved link: review with / collaborate with (sends nothing)
        </li>
        <li>
          <svg width="40" height="10" aria-hidden>
            <line x1="0" y1="5" x2="40" y2="5" className="cv-edge t-dispatch tone-accent" />
          </svg>
          Real handoffs from the outbox, with their state
        </li>
        <li>
          <svg width="40" height="10" aria-hidden>
            <line x1="0" y1="5" x2="40" y2="5" className="cv-edge t-attention" />
          </svg>
          Needs you (a reference, not proof of access)
        </li>
      </ul>
      <p className="cv-pop-note">
        <Link2 size={11} /> Drawing a line doesn't send anything. <Check size={11} /> Every send goes through the outbox's confirmation.
      </p>
    </Floating>
  );
}

export type { CanvasAgent };

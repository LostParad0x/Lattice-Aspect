import { useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, GitBranch, RefreshCw, SendHorizontal, ShieldAlert } from 'lucide-react';
import type { AgentSummary } from '@shared/types';
import { providerName, sessionHome } from '../agents/capability';
import { HANDOFF_HEADER, type DispatchRoute, type HandoffDraft, type ProjectRole, type SessionIdentity } from '@shared/orchestration';
import { api, type ApiError, type SessionRef } from '../api';
import { useApp, useWs } from '../store';
import { Modal } from '../components/ui';
import { confirmDispatch, newIdempotencyKey } from './confirm';

/**
 * A review request or a handoff (two things, two names) from one existing session to another, or a follow-up in the owner’s own words. The draft is
 * assembled without a model (git read now, the source's transcript quoted as its claims); the owner edits it, sees whose
 * permissions it runs with, and confirms. Nothing is sent before the confirmation, and a handoff always opens with a
 * fixed line that says where it came from.
 */

// What the route does, in words; how it does it (relay, daemon, a read-only turn) is the tooltip (2026-11-03).
// vocabulary: details
const ROUTE_LABEL: Record<DispatchRoute, string> = { relay: 'Into the live conversation', queue: 'Next in the same thread', continue: 'A read-only reply Lattice Aspect runs' };
const ROUTE_DETAIL: Record<DispatchRoute, string> = { relay: 'Claude relay: typed into the live Claude conversation.', queue: 'Codex: queued in the same Codex thread.', continue: 'Read-only reply: Lattice Aspect runs one reply in the conversation that can’t change files.' };
const STATE_LABEL: Record<string, string> = { supported: 'verified here', unverified: 'not tried on this PC yet', unsupported: 'not possible now', unavailable: 'AI tool unavailable' };
const OWNER_LABEL: Record<string, string> = { 'agentic-os-turn': 'Lattice Aspect is running a reply in it', 'claude-app': 'open in the Claude app', 'live-elsewhere': 'running in another app', 'codex-app': 'listed by the Codex app', 'none-observed': 'not running anywhere', unknown: 'liveness unknown' };

function ref(key: string | undefined): SessionRef | undefined {
  // every runtime (upgrade plan addition A): Gemini, Grok, OpenCode and Local are managed agents, keyed by their managed id
  const m = key ? /^(claude|codex|antigravity|grok|cursor|opencode|local):(.+)$/.exec(key) : null;
  return m ? { provider: m[1] as SessionRef['provider'], sessionId: m[2]! } : undefined;
}

export function HandoffDialog({ projectId, sourceKey, targetKey, mode = 'review', text: initialText, restoredDraft, onClose }: { projectId?: string; sourceKey?: string; targetKey?: string; mode?: 'review' | 'handoff' | 'nudge'; text?: string; restoredDraft?: { sessionId: string; version: string; dispatchId: string }; onClose: () => void }) {
  const ws = useWs();
  const toast = useApp((s) => s.toast);
  const bumpOrch = useApp((s) => s.bumpOrch);
  const openAgents = useApp((s) => s.openAgents);
  const [kind, setKind] = useState<'review' | 'handoff' | 'nudge'>(mode);
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [targets, setTargets] = useState<SessionIdentity[] | undefined>();
  const [source, setSource] = useState<string | undefined>(sourceKey);
  const [target, setTarget] = useState<string | undefined>(targetKey);
  const [route, setRoute] = useState<DispatchRoute | undefined>();
  const [objective, setObjective] = useState('');
  const [draft, setDraft] = useState<HandoffDraft | undefined>();
  const [text, setText] = useState(initialText ?? '');
  const [drafting, setDrafting] = useState(false);
  const [sending, setSending] = useState(false);
  const [crossProject, setCrossProject] = useState(false);
  const [roles, setRoles] = useState<ProjectRole[]>([]);
  const [asReviewer, setAsReviewer] = useState<boolean | undefined>();
  const [err, setErr] = useState<string | undefined>();
  const key = useRef(newIdempotencyKey());
  const retainedText = useRef(initialText);
  const body = useRef(initialText ?? ''), generated = useRef<string | undefined>(undefined), bodyScope = useRef<string | undefined>(undefined);
  const request = useRef(0);
  const selection = JSON.stringify([source, target, kind, objective.trim()]);
  const selected = useRef(selection); selected.current = selection;
  const [draftScope, setDraftScope] = useState<string>();
  const [bodyChoice, setBodyChoice] = useState<{ text: string; scope: string }>();
  const updateText = (value: string) => { body.current = value; setText(value); };
  const project = ws?.projects.find((p) => p.id === projectId);
  const nudge = kind === 'nudge';

  useEffect(() => {
    let alive = true;
    void api.agents().then((l) => alive && setAgents(l.agents)).catch(() => undefined);
    if (projectId) void api.roles(projectId).then((r) => alive && setRoles(r)).catch(() => undefined);
    void api
      .orchTargets(projectId, nudge ? undefined : source)
      .then((t) => alive && setTargets(t))
      .catch((e) => alive && setErr((e as Error).message));
    return () => {
      alive = false;
    };
  }, [projectId, source, nudge]);

  const sources = useMemo(() => agents.filter((a) => !a.sessionId.startsWith('turn_') && (!projectId || a.projectId === projectId || a.key === sourceKey)).slice(0, 40), [agents, projectId, sourceKey]);
  const chosen = targets?.find((t) => t.key === target);
  const reachable = (t: SessionIdentity) => t.routes.some((r) => r.state === 'supported' || r.state === 'unverified');
  const cap = chosen?.routes.find((r) => r.route === route) ?? chosen?.routes.find((r) => r.state === 'supported' || r.state === 'unverified');

  // sensible picks: the conversation it was opened from as the source, the first reachable session as the target
  useEffect(() => {
    if (!source && !nudge && sources.length) setSource(sources.find((a) => a.state === 'working' || a.state === 'idle')?.key ?? sources[0]!.key);
  }, [sources, source, nudge]);
  useEffect(() => {
    if (targets && !target) setTarget(targets.find(reachable)?.key);
  }, [targets, target]);
  useEffect(() => {
    setRoute(chosen?.routes.find((r) => r.state === 'supported' || r.state === 'unverified')?.route);
  }, [chosen?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  // a new draft whenever what it rests on changes (a stale draft is never sent: the server rechecks the repository)
  const makeDraft = async () => {
    const s = ref(source);
    const t = ref(target);
    if (!s || !t || nudge) return;
    const ticket = ++request.current, scope = selected.current;
    setDrafting(true);
    setErr(undefined);
    try {
      const d = await api.handoffDraft({ kind: kind === 'handoff' ? 'handoff' : 'review', projectId, source: s, target: t, objective: objective.trim() || undefined });
      if (ticket !== request.current || selected.current !== scope) return;
      const resolvedScope = JSON.stringify([source, target, kind, objective.trim() || d.objective]);
      setDraft(d);
      setDraftScope(resolvedScope);
      const retained = retainedText.current; retainedText.current = undefined;
      const authored = retained !== undefined || body.current !== '' && body.current !== generated.current;
      if (authored && bodyScope.current !== undefined && bodyScope.current !== resolvedScope) {
        setBodyChoice({ text: d.text, scope: resolvedScope });
      } else {
        if (!authored) updateText(d.text);
        bodyScope.current = resolvedScope; generated.current = d.text; setBodyChoice(undefined);
      }
      if (!objective.trim()) setObjective(d.objective);
    } catch (e) {
      if (ticket === request.current && selected.current === scope) setErr((e as Error).message);
    } finally {
      if (ticket === request.current) setDrafting(false);
    }
  };
  useEffect(() => {
    if (!nudge && source && target && draftScope !== selection) {
      const timer = window.setTimeout(() => { void makeDraft(); }, 150);
      // This ref is a ticket counter. Invalidate whichever draft request is current when the selection changes.
      const invalidate = () => { request.current++; };
      return () => { window.clearTimeout(timer); invalidate(); };
    }
  }, [source, target, kind, objective]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const generation = request; return () => { generation.current++; }; }, []);

  const otherProject = !!(chosen?.projectId && projectId && chosen.projectId !== projectId);
  const reviewer = roles.find((r) => r.role === 'reviewer')?.sessionKey;
  const keepReviewer = asReviewer ?? (!!chosen && chosen.key === reviewer);
  const canSend = !!(chosen && cap && (cap.state === 'supported' || cap.state === 'unverified') && text.trim() && !sending && !drafting && !bodyChoice && (!otherProject || crossProject) && (nudge || draft && draftScope === selection));

  const send = async () => {
    const t = ref(target);
    if (!t || !cap || !canSend) return;
    setSending(true);
    setErr(undefined);
    try {
      // the project's reviewer is only a suggestion for next time: it routes nothing and grants nothing
      if (projectId && chosen && !nudge && keepReviewer !== (chosen.key === reviewer)) void api.setRole(projectId, 'reviewer', keepReviewer ? chosen.key : null).catch(() => undefined);
      const rec = await api.dispatchPrepare({ idempotencyKey: key.current, kind: nudge ? 'nudge' : 'handoff', projectId, target: t, route: cap.route, text: text.trim(), objective: nudge ? undefined : objective.trim() || undefined, source: nudge ? undefined : ref(source), tree: draft?.refs?.tree, allowCrossProject: otherProject || undefined, restoredDraft });
      const done = await confirmDispatch(rec);
      bumpOrch();
      if (!done) {
        toast('Saved in the outbox, not sent. Review and send it from the project page when you are ready.', 'info');
        onClose();
        return;
      }
      toast(done.state === 'held' ? `On hold: ${done.stateReason ?? 'needs reviewing again'}` : done.queue ? 'Confirmed, waiting for a free slot' : 'Confirmed, sending', done.state === 'held' ? 'warn' : 'ok');
      onClose();
    } catch (e) {
      const ae = e as ApiError;
      setErr(ae.code === 'STALE' ? `${ae.message}` : ae.message);
      if (ae.code === 'STALE') setDraft(undefined);
    } finally {
      setSending(false);
    }
  };

  const verified = draft?.facts.filter((f) => f.basis === 'verified') ?? [];
  const claimed = draft?.facts.filter((f) => f.basis === 'transcript') ?? [];

  return (
    <Modal
      title={nudge ? 'Follow up' : kind === 'review' ? 'Request a review' : 'Hand off'}
      size="wide"
      onClose={onClose}
      footer={
        <>
          <span className="tiny faint">{nudge ? 'Goes in your own words. ' : ''}Nothing is sent until you confirm. A reply is tracked here, not taken as done.</span>
          <span className="grow" />
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={!canSend} onClick={() => void send()} data-testid="handoff-send">
            <SendHorizontal size={13} /> Review and send…
          </button>
        </>
      }
    >
      <div className="ho-grid">
        <div className="ho-side">
          {!nudge ? (
            <div className="field">
              <label className="label">Kind</label>
              <div className="seg" role="group" aria-label="Kind">
                {(['review', 'handoff'] as const).map((k) => (
                  <button key={k} aria-pressed={kind === k} onClick={() => setKind(k)}>
                    {k === 'review' ? 'Review request' : 'Handoff'}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          {!nudge ? (
            <div className="field">
              <label className="label" htmlFor="ho-source">From (source work)</label>
              <select id="ho-source" className="select" value={source ?? ''} onChange={(e) => setSource(e.target.value || undefined)}>
                {sources.map((a) => (
                  <option key={a.key} value={a.key}>
                    {providerName(a.provider)} · {sessionHome(a)} · {a.title.slice(0, 70)} ({a.state})
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          <div className="field">
            <label className="label" htmlFor="ho-target">To (an existing session)</label>
            <select id="ho-target" className="select" value={target ?? ''} onChange={(e) => setTarget(e.target.value || undefined)} aria-label="Target session">
              {!targets ? <option value="">Looking…</option> : null}
              {(targets ?? []).map((t) => (
                <option key={t.key} value={t.key} disabled={!reachable(t)}>
                  {providerName(t.provider)} · {t.title.slice(0, 70)}
                  {t.key === reviewer ? ' (this project’s reviewer)' : ''}
                  {t.projectId && t.projectId !== projectId ? ' (another project)' : ''}
                  {reachable(t) ? '' : ` (${STATE_LABEL[t.routes[0]?.state ?? 'unsupported']})`}
                </option>
              ))}
            </select>
          </div>
          {chosen ? (
            <div className="ho-target">
              <div className="tiny">
                <b>{OWNER_LABEL[chosen.owner.kind] ?? chosen.owner.kind}</b> <span className="faint">· from {chosen.owner.source}</span>
              </div>
              {chosen.routes.length > 1 ? (
                <select className="select" value={route ?? ''} onChange={(e) => setRoute(e.target.value as DispatchRoute)} aria-label="How it is sent" title={route ? ROUTE_DETAIL[route] : undefined}>
                  {chosen.routes.map((r) => (
                    <option key={r.route} value={r.route} disabled={r.state === 'unsupported' || r.state === 'unavailable'} title={ROUTE_DETAIL[r.route]}>
                      {ROUTE_LABEL[r.route]} ({STATE_LABEL[r.state]})
                    </option>
                  ))}
                </select>
              ) : null}
              {cap ? (
                <div className={`ho-perm ${cap.writeCapable === false ? '' : 'warn'}`} title={ROUTE_DETAIL[cap.route]}>
                  <ShieldAlert size={12} aria-hidden /> {ROUTE_LABEL[cap.route]}: runs with {cap.permissions}.{cap.writeCapable === true ? ' It can change files.' : cap.writeCapable === 'unknown' ? ' Whether it can change files is not known.' : ''}
                  {cap.state === 'unverified' ? ' Not tried on this PC yet.' : ''}
                  {cap.state === 'unsupported' || cap.state === 'unavailable' ? ` ${cap.detail}` : ''}
                </div>
              ) : null}
              {otherProject ? (
                <label className="tiny ho-cross">
                  <input type="checkbox" checked={crossProject} onChange={(e) => setCrossProject(e.target.checked)} /> Send to a session in another project on purpose
                </label>
              ) : null}
              {projectId && !nudge ? (
                <label className="tiny ho-role" title="Suggests this session first for reviews in this project. It is only a suggestion: it sends nothing and grants nothing, and you can change it any time.">
                  <input type="checkbox" checked={keepReviewer} onChange={(e) => setAsReviewer(e.target.checked)} /> Suggest it first for reviews in this project
                </label>
              ) : null}
              <button className="pj-link tiny" onClick={() => (openAgents(null, chosen.key), onClose())}>
                Open this session
              </button>
            </div>
          ) : null}
          {!nudge ? (
            <div className="field">
              <label className="label" htmlFor="ho-objective">Asked of the target</label>
              <textarea id="ho-objective" className="textarea" rows={3} value={objective} onChange={(e) => setObjective(e.target.value)} />
            </div>
          ) : null}
          {draft ? (
            <div className="ho-facts">
              <div className="ho-facts-h">
                <GitBranch size={12} aria-hidden /> Checked by Lattice Aspect
              </div>
              {verified.length ? verified.map((f, i) => <div key={i} className="tiny">{f.text}</div>) : <div className="tiny faint">No repository facts (not a git folder Lattice Aspect could read).</div>}
              {draft.refs ? <details open={draft.refs.strength === 'qualified'}><summary>Repository details · {draft.refs.strength ?? 'qualified'}</summary><p className="tiny">Up to 20,000 folder entries and 2,000 changed files are read, at most 16 MB per file and 64 MB in all. Files left out: {draft.refs.omittedFiles ?? 0}. Linked and sensitive content is not read.</p>{(draft.refs.files ?? []).slice(0, 40).map(f => <div className="tiny" key={f.path}>{f.path} · {f.strength ?? 'content'}{f.omission ? ` · ${f.omission}` : ''}</div>)}{(draft.refs.files?.length ?? 0) > 40 ? <p className="tiny">{draft.refs.files!.length - 40} more files are kept. This preview shows 40.</p> : null}</details> : null}
              <div className="ho-facts-h">
                <BookOpen size={12} aria-hidden /> From the source's transcript (claims, not verified)
              </div>
              {claimed.length ? claimed.map((f, i) => <div key={i} className="tiny">{f.text}</div>) : <div className="tiny faint">Nothing to quote yet.</div>}
              {draft.warnings.map((w, i) => (
                <div key={i} className="tiny ho-warn">
                  {w}
                </div>
              ))}
            </div>
          ) : null}
        </div>
        <div className="ho-main">
          {!nudge ? (
            <div className="ho-header" title="Every handoff starts with this line. You can’t remove it.">
              {HANDOFF_HEADER}
            </div>
          ) : null}
          {bodyChoice ? <div className="ho-warn" role="alert">
            <p>The source, recipient, kind or goal changed. Your edited message is kept. Choose how it should apply to this choice.</p>
            <button className="btn sm" disabled={draftScope !== selection || drafting} onClick={() => { updateText(bodyChoice.text); generated.current = bodyChoice.text; bodyScope.current = bodyChoice.scope; setBodyChoice(undefined); }}>Use regenerated draft</button>
            <button className="btn sm ghost" disabled={draftScope !== selection || drafting} onClick={() => { generated.current = bodyChoice.text; bodyScope.current = bodyChoice.scope; setBodyChoice(undefined); }}>Keep my edited message for this selection</button>
          </div> : null}
          <textarea className="textarea mono ho-text" value={text} onChange={(e) => updateText(e.target.value)} placeholder={nudge ? 'Your follow-up, in your own words.' : drafting ? 'Drafting…' : 'The draft appears here.'} aria-label="Message" rows={18} />
          <div className="row tiny faint">
            <span>{text.length.toLocaleString()} / {nudge ? '4,000' : '8,000'} characters</span>
            <span className="grow" />
            {!nudge ? (
              <button className="btn sm ghost" onClick={() => void makeDraft()} disabled={drafting || !source || !target} title="Refresh repository observations while keeping the edited handoff body">
                <RefreshCw size={12} className={drafting ? 'spin' : undefined} /> Refresh facts
              </button>
            ) : null}
          </div>
          {err ? <div className="ho-err">{err}</div> : null}
          {project ? <div className="tiny faint">Project: {project.name}</div> : null}
        </div>
      </div>
    </Modal>
  );
}

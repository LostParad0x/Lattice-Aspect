import { useMemo, useRef, useState } from 'react';
import { Hammer, Info } from 'lucide-react';
import type { IssueDetail, IssueTaskView, WorkPreview } from '@shared/issues';
import type { TeamSummary } from '@shared/teams';
import { issuesApi, newRequestKey } from './api';
import { conflictOf } from './edit';
import { useIssueDraft } from './issue-form-draft';

/**
 * Work on this (2026-11-19, package B1; assignment section 5): pick a team and a task role, see the preview (the team, the
 * role, the issue brief the task will carry, the acceptance criteria, the evidence chosen and the related work there is),
 * then create the task and link it through the existing route. Creating it starts nothing: no agent is started, assigned
 * or sent anything. Starting work stays the team's own explicit action.
 */

const KINDS = [
  { id: 'implement', label: 'Implement' }, { id: 'review', label: 'Review' }, { id: 'verify', label: 'Verify' }, { id: 'general', label: 'General' },
] as const;
type Kind = (typeof KINDS)[number]['id'];

export function WorkOnThis({ detail, teams, onDone, onCancel, onOpenTeam }: { detail: IssueDetail; teams: TeamSummary[]; onDone: (d: IssueDetail, task: IssueTaskView) => void; onCancel: () => void; onOpenTeam: (teamId: string) => void }) {
  const { issue } = detail;
  const live = teams.filter((t) => !t.archivedAt);
  const mine = live.filter((t) => t.projectId === issue.projectId), others = live.filter((t) => t.projectId !== issue.projectId);
  const [teamId, setTeamId] = useState(mine[0]?.id ?? '');
  const [kind, setKind] = useState<Kind>('implement');
  const draft = useIssueDraft(issue, 'work-title', { title: issue.title.slice(0, 200) });
  const { title } = draft.fields;
  const evidence = issue.evidence.filter((e) => !e.removed);
  const [chosen, setChosen] = useState<string[]>(evidence.slice(-3).map((e) => e.id));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [created, setCreated] = useState<IssueTaskView>();
  // one request key for this preview: a retry after a timeout returns the task the first try made
  const key = useRef(newRequestKey());
  const input = useMemo(() => ({ teamId, kind, ...(title.trim() ? { title: title.trim() } : {}), evidenceIds: chosen }), [teamId, kind, title, chosen]);
  // A title edited in another open panel also invalidates this preview.
  const [result, setPreview] = useState<{ input: typeof input; view: WorkPreview }>();
  const available = live.some(t => t.id === teamId);
  const preview = available && result?.input === input ? result.view : undefined;
  const ask = async () => {
    setBusy(true); setError(undefined);
    try { setPreview({ input, view: await issuesApi.workPreview(issue.projectId, issue.id, input) }); key.current = newRequestKey(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const create = async (revision = detail.issue.revision) => {
    const release = draft.retain();
    setBusy(true); setError(undefined);
    try {
      const r = await issuesApi.workCreate(issue.projectId, issue.id, { ...input, idempotencyKey: key.current, expectedRevision: revision });
      draft.clear();
      setCreated(r.task);
      onDone(r.detail, r.task);
    } catch (e) {
      const cur = conflictOf(e);
      // only the revision moved (a link, a note): the same request again on the current one, with the same key
      if (cur && cur.issue.revision !== revision) { await create(cur.issue.revision); return; }
      setError((e as Error).message);
    } finally { release(); setBusy(false); }
  };
  if (draft.waiting) return draft.waiting;
  if (created) return (
    <section className="is-sheet" aria-label="Work on this">
      <h4><Hammer size={13} aria-hidden /> Task created and linked</h4>
      <p>T{created.number ?? '?'} “{created.title}” is on {created.teamName}’s board{result?.view.paused ? ', paused, because a Team Run is running there' : ', unassigned'}. Nothing was started.</p>
      <div className="is-sheet-foot"><button className="btn sm primary" onClick={() => onOpenTeam(created.teamId)}>Open the team’s tasks</button><button className="btn sm ghost" onClick={onCancel}>Done</button></div>
    </section>
  );
  return (
    <section className="is-sheet is-work" aria-label="Work on this">
      <h4><Hammer size={13} aria-hidden /> Work on this</h4>
      {draft.notice}
      <p className="is-plain"><Info size={13} aria-hidden /> Creating the task starts nothing: no agent is started, assigned or sent anything. Start it from the team’s board when you choose.</p>
      <div className="is-cap-row">
        <label className="is-field"><span>Team</span>
          <select className="select" value={available ? teamId : ''} onChange={(e) => { setTeamId(e.target.value); setPreview(undefined); }}>
            <option value="">Choose a team</option>
            {mine.length ? <optgroup label="This project">{mine.map((t) => <option key={t.id} value={t.id}>{t.name}{t.run === 'running' ? ' (Team Run running)' : ''}</option>)}</optgroup> : null}
            {others.length ? <optgroup label="Other projects">{others.map((t) => <option key={t.id} value={t.id}>{t.name}{t.projectName ? ` · ${t.projectName}` : ''}</option>)}</optgroup> : null}
          </select>
        </label>
        <fieldset className="is-field is-seg"><legend>Task role</legend><div role="radiogroup" aria-label="Task role">{KINDS.map((k) => <button key={k.id} type="button" role="radio" aria-checked={kind === k.id} className={kind === k.id ? 'on' : ''} onClick={() => { setKind(k.id); setPreview(undefined); }}>{k.label}</button>)}</div></fieldset>
      </div>
      <label className="is-field"><span>Task title</span><input value={title} maxLength={200} onChange={(e) => { draft.edit({ title: e.target.value }); setPreview(undefined); }} /></label>
      {evidence.length ? (
        <fieldset className="is-field"><legend>Evidence the brief names</legend>
          {evidence.map((e) => <label key={e.id} className="is-check"><input type="checkbox" checked={chosen.includes(e.id)} onChange={(ev) => { setChosen(ev.target.checked ? [...chosen, e.id].slice(0, 20) : chosen.filter((x) => x !== e.id)); setPreview(undefined); }} /> {e.name} <span className="faint">{e.kind.replace('-', ' ')}</span></label>)}
        </fieldset>
      ) : null}
      {!live.length ? <p className="is-warn-line">There’s no team to give it to. Create a team in the Team panel first.</p> : null}
      {preview ? <PreviewView preview={preview} /> : null}
      {error ? <p className="err" role="alert">{error}</p> : null}
      <div className="is-sheet-foot">
        {preview ? <button className="btn sm primary" disabled={busy} onClick={() => void create()}>Create and link the task</button> : <button className="btn sm primary" disabled={busy || !available} onClick={() => void ask()}>Preview</button>}
        {preview ? <button className="btn sm ghost" disabled={busy} onClick={() => setPreview(undefined)}>Change</button> : null}
        <button className="btn sm ghost" disabled={busy} onClick={() => { if (draft.clear()) onCancel(); }}>{draft.cancelLabel}</button>
      </div>
    </section>
  );
}

/** The preview as the service worked it out: exactly what the task will carry. */
export function PreviewView({ preview }: { preview: WorkPreview }) {
  return (
    <div className="is-preview" aria-label="Preview of the task">
      <dl className="is-preview-dl">
        <dt>Team</dt><dd>{preview.team.name}{preview.team.running ? ' · a Team Run is running' : ''}</dd>
        <dt>Role</dt><dd>{preview.kind}</dd>
        <dt>Title</dt><dd>{preview.title}</dd>
        <dt>It will be</dt><dd>{preview.paused ? 'Created paused: nothing picks it up until you resume it.' : 'Created unassigned: nothing picks it up until you give it an owner and start it.'}</dd>
      </dl>
      <div className="is-field"><span>Acceptance criteria</span>{preview.acceptance.length ? <ul className="is-criteria">{preview.acceptance.map((c, i) => <li key={i}>{c}</li>)}</ul> : <p className="is-warn-line">None written yet: the brief asks the agent to confirm what “fixed” means first.</p>}</div>
      <div className="is-field"><span>Evidence named</span>{preview.evidence.length ? <ul className="is-criteria">{preview.evidence.map((e) => <li key={e.id}>{e.name} <span className="faint">{e.kind}</span></li>)}</ul> : <p className="faint">None.</p>}</div>
      <div className="is-field"><span>Related work there is</span>{preview.existing.length ? <ul className="is-criteria">{preview.existing.map((t) => <li key={t.linkId}>T{t.number ?? '?'} {t.title} · {t.teamName} · {t.gone ? 'gone' : t.status}</li>)}</ul> : <p className="faint">No task works on it yet.</p>}</div>
      {preview.warnings.map((w) => <p key={w} className="is-warn-line">{w}</p>)}
      <details className="is-more" open><summary>The issue brief the task carries</summary><pre className="is-brief">{preview.brief}</pre></details>
    </div>
  );
}

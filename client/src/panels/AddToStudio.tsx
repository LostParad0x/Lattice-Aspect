import { useCallback, useEffect, useState } from 'react';
import { Check, Film, Image as ImageIcon, Plus, RotateCcw, Sparkles, X } from 'lucide-react';
import { relTime } from '../components/ui';
import { NOTHING_RAN_TEXT, noEditorRunText, oursLeftOutText, savedWords,type EditorAdded, type EditorRunView, type EditorRunsReport } from '@shared/local-media-own';
import { studioApi } from './studio-api';
import './creative-studio.css';

/**
 * The Advanced Workflow Editor's Add to Creative Studio (2026-11-23; docs/LOCAL-MEDIA.md, "Moving workflows between the
 * modes"). The owner's vision text that day: "Workflows can move between these experiences, allowing complex pipelines to
 * power approachable creative interfaces."
 *
 * A sheet under the editor's bar (it pushes ComfyUI's page down rather than covering it, so the desktop app's laid page
 * keeps working beside it). It reads the running ComfyUI's own history through the service (ComfyUI's page is another
 * origin and is never asked for its graph) and offers the newest run that finished without an error as "the workflow you
 * just ran": what it saved, with its picture or video, how many nodes, when; the few runs before it in a short list. The runs
 * Lattice Aspect sent itself (Creative Studio's Create, Your own workflows) are left out by the service and counted, so the
 * default is always a run from the editor, and with none the sheet says so instead of offering a Studio run. Add asks
 * only for a name (the start of its save node's file name to begin with) and makes it a model card in Creative Studio. With
 * nothing run yet, one sentence says to run it once in the editor first. Nothing is exported, pasted or saved as a file.
 */

export interface AddToStudioProps {
  /** The profile whose ComfyUI the editor shows. */
  profile: string;
  onClose: () => void;
  /** Open Creative Studio with the new model picked. */
  onOpenStudio?: (recipe: string) => void;
}

export function AddToStudio({ profile, onClose, onOpenStudio }: AddToStudioProps) {
  const [report, setReport] = useState<EditorRunsReport>();
  const [error, setError] = useState<string>();
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [added, setAdded] = useState<EditorAdded>();
  const load = useCallback(() => {
    setReading(true);
    return studioApi.editorRuns(profile).then((r) => (setReport(r), setError(undefined))).catch((err) => setError((err as Error).message)).finally(() => setReading(false));
  }, [profile]);
  useEffect(() => { void load(); }, [load]);
  return (
    <AddToStudioView
      report={report}
      error={error}
      reading={reading}
      busy={busy}
      added={added}
      onLookAgain={() => void load()}
      onAdd={(promptId, name) => { setBusy(true); return studioApi.addFromRun({ profile, promptId, name }).then(setAdded).finally(() => setBusy(false)); }}
      onAnother={() => { setAdded(undefined); void load(); }}
      onClose={onClose}
      onOpenStudio={onOpenStudio}
    />
  );
}

export interface AddToStudioViewProps {
  report?: EditorRunsReport;
  error?: string;
  reading?: boolean;
  busy?: boolean;
  added?: EditorAdded;
  onLookAgain?: () => void;
  onAdd?: (promptId: string, name: string) => Promise<unknown>;
  onAnother?: () => void;
  onClose?: () => void;
  onOpenStudio?: (recipe: string) => void;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const when = (at?: number) => (at ? relTime(new Date(at).toISOString()) : '');
const facts = (r: EditorRunView) => [cap(savedWords(r.files)), `${r.nodes} ${r.nodes === 1 ? 'node' : 'nodes'}`, r.at ? `ran ${when(r.at)}` : ''].filter(Boolean).join(' · ');

function Thumb({ run, small }: { run: EditorRunView; small?: boolean }) {
  const kind = run.thumb?.kind ?? run.makes;
  if (run.thumb?.kind === 'image') return <img className="cs-add-media" src={run.thumb.url} alt="" loading="lazy" />;
  if (run.thumb?.kind === 'video') return <video className="cs-add-media" src={`${run.thumb.url}#t=0.1`} muted playsInline preload="metadata" aria-hidden />;
  return <span className="cs-add-media cs-add-blank" aria-hidden>{kind === 'video' ? <Film size={small ? 14 : 22} /> : <ImageIcon size={small ? 14 : 22} />}</span>;
}

export function AddToStudioView(p: AddToStudioViewProps) {
  const [chosen, setChosen] = useState<string>();
  const [names, setNames] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string>();
  const runs = p.report?.runs ?? [];
  const run = runs.find((r) => r.promptId === chosen) ?? runs[0];
  const name = run ? (names[run.promptId] ?? run.name) : '';
  const add = () => {
    if (!run || run.problem || !name.trim()) return;
    setProblem(undefined);
    void p.onAdd?.(run.promptId, name.trim())?.catch((err: Error) => setProblem(err.message));
  };
  const head = (
    <header className="cs-add-head">
      <span className="cs-add-icon" aria-hidden><Sparkles size={16} /></span>
      <div className="cs-add-titles">
        <h3 className="cs-add-title">Add to Creative Studio</h3>
        <p className="cs-add-lead">The workflow becomes a model in Creative Studio, its settings plain controls there.</p>
      </div>
      <button type="button" className="sw-icon-btn cs-add-close" aria-label="Close" onClick={p.onClose}><X size={15} aria-hidden /></button>
    </header>
  );
  const lookAgain = (
    <button type="button" className="btn sm ghost" disabled={p.reading} onClick={p.onLookAgain}>
      <RotateCcw size={13} aria-hidden /> {p.reading ? 'Looking…' : 'Look again'}
    </button>
  );
  let body;
  if (p.added) {
    body = (
      <div className="cs-add-done" role="status">
        <span className="cs-add-ok" aria-hidden><Check size={16} /></span>
        <p>Added to Creative Studio as <b>{p.added.name}</b>, a {p.added.makes === 'video' ? 'video' : 'picture'} model. Edit settings on its card there chooses which of its settings show.</p>
        <span className="cs-add-acts">
          <button type="button" className="btn primary" onClick={() => p.onOpenStudio?.(p.added!.recipe)}><Sparkles size={14} aria-hidden /> Open in Creative Studio</button>
          <button type="button" className="btn ghost" onClick={p.onAnother}>Add another run</button>
        </span>
      </div>
    );
  } else if (!p.report && p.error) {
    body = <div className="cs-add-empty"><p className="sy-bad" role="alert">{p.error}</p>{lookAgain}</div>;
  } else if (!p.report) {
    body = <p className="cs-add-empty faint">Reading ComfyUI&apos;s recent runs…</p>;
  } else if (!run) {
    body = (
      <div className="cs-add-empty">
        <p className="cs-add-say">{p.report.ours ? noEditorRunText(p.report.ours) : NOTHING_RAN_TEXT}</p>
        {p.report.queued ? <p className="faint tiny">ComfyUI is running a workflow now; press Look again once it finishes.</p> : null}
        {p.report.failed ? <p className="faint tiny">{p.report.failed === 1 ? 'One run that ended with an error is' : `${p.report.failed} runs that ended with an error are`} not offered.</p> : null}
        {lookAgain}
      </div>
    );
  } else {
    body = (
      <>
        <div className="cs-add-main">
          <figure className="cs-add-thumb">
            <Thumb run={run} />
          </figure>
          <form className="cs-add-form" aria-label="The run to add" onSubmit={(e) => (e.preventDefault(), add())}>
            <span className="cs-cap">{run === runs[0] ? 'The workflow you just ran' : 'An earlier run'}</span>
            <p className="cs-add-facts">{facts(run)}</p>
            <label className="cs-add-name">
              <span className="cs-ctl-cap">Name</span>
              <input className="input" value={name} maxLength={80} aria-label="Name" onChange={(e) => setNames((m) => ({ ...m, [run.promptId]: e.target.value }))} />
            </label>
            {run.problem ? <p className="sy-warn tiny">{run.problem}</p> : null}
            {problem ? <p className="sy-bad tiny" role="alert">{problem}</p> : null}
            <span className="cs-add-acts">
              <button type="submit" className="btn primary" disabled={!!run.problem || !name.trim() || p.busy}><Plus size={14} aria-hidden /> {p.busy ? 'Adding…' : 'Add'}</button>
              <button type="button" className="btn ghost" onClick={p.onClose}>Cancel</button>
            </span>
          </form>
        </div>
        {runs.length > 1 ? (
          <div className="cs-add-earlier">
            <span className="cs-cap">Recent runs, newest first</span>
            <ul className="cs-add-list" aria-label="Recent runs">
              {runs.map((r) => (
                <li key={r.promptId}>
                  <button type="button" className={r === run ? 'cs-add-row on' : 'cs-add-row'} aria-pressed={r === run} onClick={() => setChosen(r.promptId)}>
                    <Thumb run={r} small />
                    <span className="cs-add-row-text">
                      <b>{names[r.promptId] ?? r.name}</b>
                      <small>{facts(r)}</small>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <p className="cs-add-foot faint tiny">
          Read from this ComfyUI&apos;s own history, which holds the runs since it started: the workflow is kept exactly as ComfyUI ran it, with nothing to export or paste.
          {p.report.failed ? ` ${p.report.failed === 1 ? 'One run that ended with an error is' : `${p.report.failed} runs that ended with an error are`} not offered.` : ''}
          {p.report.ours ? ` ${oursLeftOutText(p.report.ours)}` : ''}
        </p>
      </>
    );
  }
  return (
    <section className="cs-add" aria-label="Add to Creative Studio">
      {head}
      {body}
    </section>
  );
}

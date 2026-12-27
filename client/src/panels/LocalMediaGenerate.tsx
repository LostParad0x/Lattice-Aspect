import { useEffect, useState } from 'react';
import { relTime } from '../components/ui';
import { CommitWarning, Field, Section } from './media-form';
import {
  WORKFLOW_MAX_BYTES, clockText, parseWorkflowText, runLimitProblem, secondsText, settingLabel, valueProblem,
  type ExposedSetting, type GenerateReport, type MediaRunView, type MediaWorkflowView, type RunInput, type SettingValue, type WorkflowSetting,
} from '@shared/local-media-generate';

/**
 * Image and video, the Generate tab (cockpit plan M3, 2026-11-22; docs/LOCAL-MEDIA.md, "The Generate tab"). In the panel's
 * design language (the Local models layout "lm-", the launch profile form "lp-", the panel's own few rules "mv-" in
 * styles/tools.css; theme tokens only), top to bottom:
 *  - Generate: a running ComfyUI the app started and a workflow, the settings its form exposes, the run's time limit, and
 *    Generate. While a run is in flight: its elapsed time and Cancel (no progress bar: ComfyUI's history says only done or
 *    not). Picture inputs come later, and the tab says so.
 *  - Runs: the last 20, newest first, each with its state, the settings it used, ComfyUI's own failure text, and its files:
 *    pictures as <img>, videos as <video controls>, through the service's view route while that ComfyUI runs, and where each
 *    file is on disk as text.
 *  - Workflows: each workflow added, with Settings (tick which plain inputs the form exposes, each with an optional label),
 *    Rename and Remove.
 *  - Add a workflow: a name, then a .json file or its pasted text. Checked on the page with the service's own rules first.
 * Every empty state says the next step in one sentence.
 */

export const NO_SERVER_TEXT = 'Start a server on the Servers tab first.';
export const EXPORT_HINT = 'In ComfyUI\'s editor, choose Workflow › Export (API) to save your workflow in API format. Add that file or paste its text under Add a workflow, below.';
export const PICTURES_LATER = 'Picture inputs come later: a workflow that loads a picture uses the one it was exported with.';

export interface GenerateTabProps {
  gen?: GenerateReport;
  error?: string;
  busy?: string;
  now: number;
  onServers?: () => void;
  onRun?: (input: RunInput) => Promise<unknown>;
  onCancel?: (id: string) => void;
  onAdd?: (name: string, text: string) => Promise<unknown>;
  onSave?: (id: string, patch: { name?: string; settings?: ExposedSetting[] }) => Promise<unknown>;
  onRemove?: (id: string) => void;
}

export function GenerateTab(props: GenerateTabProps) {
  const { gen, error } = props;
  if (error) return <p className="sy-bad" role="alert">Your own workflows could not be read: {error}</p>;
  if (!gen) return <p className="faint">Reading the workflows and runs…</p>;
  return (
    <>
      <div className="sy-na" aria-label="Generate">
        <h4>Generate</h4>
        {!gen.servers.length ? (
          <p className="faint tiny">
            Start a server on the{' '}
            <button type="button" className="ide-link" onClick={props.onServers}>
              Servers tab
            </button>{' '}
            first.
          </p>
        ) : null}
        {!gen.workflows.length ? <p className="faint tiny">{EXPORT_HINT}</p> : null}
        {gen.servers.length && gen.workflows.length ? <RunForm {...props} gen={gen} /> : null}
        <p className="faint tiny">{PICTURES_LATER}</p>
      </div>
      <div className="sy-na" aria-label="Runs">
        <h4>Runs</h4>
        {gen.runs.length ? (
          <ul className="pf-crew" aria-label="Runs, newest first">
            {gen.runs.map((r, i) => (
              <RunRow key={r.id} r={r} newest={i === 0} now={props.now} busy={props.busy} onCancel={props.onCancel} />
            ))}
          </ul>
        ) : (
          <p className="faint tiny">No run yet. The last {gen.limits.keepRuns} are kept here, each with the settings it used.</p>
        )}
      </div>
      <div className="sy-na" aria-label="Workflows">
        <h4>Workflows</h4>
        {gen.workflows.length ? (
          <ul className="pf-crew" aria-label="Workflows added">
            {gen.workflows.map((w) => (
              <WorkflowRow key={w.id} w={w} busy={props.busy} onSave={props.onSave} onRemove={props.onRemove} />
            ))}
          </ul>
        ) : (
          <p className="faint tiny">No workflow added yet.</p>
        )}
      </div>
      <AddWorkflow busy={props.busy} onAdd={props.onAdd} />
    </>
  );
}

// ------------------------------------------------------------------------------------------------ the form

const SEEDS = ['seed', 'noise_seed'];
type Raw = string | boolean;

/** A setting's form value in its own type (a number field's text read as a number; an empty one is not a number). */
const typed = (s: WorkflowSetting, raw: Raw): SettingValue => (s.kind === 'boolean' ? raw === true : s.kind === 'string' ? String(raw) : String(raw).trim() === '' ? NaN : Number(raw));

function RunForm({ gen, busy, now, onRun, onCancel }: GenerateTabProps & { gen: GenerateReport }) {
  const [server, setServer] = useState(gen.servers[0]!.id);
  const [workflow, setWorkflow] = useState(gen.workflows[0]!.id);
  const [values, setValues] = useState<Record<string, Raw>>({});
  const [limit, setLimit] = useState(String(gen.limits.runLimitDefaultMin));
  const [problem, setProblem] = useState<string>();
  const srv = gen.servers.find((s) => s.id === server) ?? gen.servers[0]!;
  const wf = gen.workflows.find((w) => w.id === workflow) ?? gen.workflows[0]!;
  const exposed = wf.settings.filter((s) => s.exposed);
  const key = (s: WorkflowSetting) => JSON.stringify([wf.id, s.node, s.input]);
  const raw = (s: WorkflowSetting): Raw => values[key(s)] ?? (s.kind === 'boolean' ? s.value === true : String(s.value));
  const set = (s: WorkflowSetting, v: Raw) => setValues((m) => ({ ...m, [key(s)]: v }));
  const sent = exposed.map((s) => ({ node: s.node, input: s.input, value: typed(s, raw(s)) }));
  const first = exposed.map((s, i) => valueProblem(s.kind, sent[i]!.value, settingLabel(s))).find(Boolean) ?? runLimitProblem(Number(limit));
  const inFlight = gen.runs.find((r) => r.state === 'running' && r.profile === srv.id);
  const submit = () => {
    setProblem(undefined);
    void onRun?.({ profile: srv.id, workflow: wf.id, values: sent, limitMin: Number(limit) })?.catch((err: Error) => setProblem(err.message));
  };
  return (
    <form className="lp-form mv-gen" aria-label="Generate with a workflow" onSubmit={(e) => (e.preventDefault(), submit())}>
      <Section>
        <Field label="Server" span="s3">
          <select className="select" value={srv.id} onChange={(e) => setServer(e.target.value)}>
            {gen.servers.map((s) => (
              <option key={s.id} value={s.id}>
                {`${s.name} · 127.0.0.1:${s.port}${s.card ? ` · ${s.card}` : ''}${s.busy ? ' (generating)' : ''}`}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Workflow" span="s3">
          <select className="select" value={wf.id} onChange={(e) => setWorkflow(e.target.value)}>
            {gen.workflows.map((w) => (
              <option key={w.id} value={w.id}>
                {`${w.name} (${w.nodes} ${w.nodes === 1 ? 'node' : 'nodes'})`}
              </option>
            ))}
          </select>
        </Field>
      </Section>
      <Section title="Settings">
        {exposed.length ? (
          exposed.map((s) => <SettingField key={key(s)} s={s} raw={raw(s)} onChange={(v) => set(s, v)} />)
        ) : (
          <p className="faint tiny s6">This workflow&apos;s form exposes no settings, so it runs as it was exported. Choose some with Settings under Workflows, below.</p>
        )}
      </Section>
      <div className="lp-sec lp-end">
        {problem ? <p className="sy-bad" role="alert">{problem}</p> : null}
        <div className="lp-foot">
          <label className="lp-inline">
            Time limit <input className="input" type="number" min={1} max={gen.limits.runLimitMaxMin} step={1} value={limit} onChange={(e) => setLimit(e.target.value)} /> minutes
          </label>
          {inFlight ? (
            <>
              <span className="mv-elapsed" role="status">
                {`Generating, ${clockText((now - Date.parse(inFlight.startedAt)) / 1000)}`}
              </span>
              <button type="button" className="btn sm" disabled={busy === `${inFlight.id}:cancel`} onClick={() => onCancel?.(inFlight.id)}>
                {busy === `${inFlight.id}:cancel` ? 'Cancelling…' : 'Cancel'}
              </button>
            </>
          ) : (
            <button type="submit" className="btn sm primary" disabled={!!busy || !!first}>
              {busy === 'run' ? 'Sending…' : 'Generate'}
            </button>
          )}
          {first && !inFlight ? <span className="faint tiny">{first}</span> : null}
        </div>
        <p className="faint tiny">At the time limit, or on Cancel, Lattice Aspect asks ComfyUI to interrupt the run. Only the settings shown are changed; the rest of the workflow is sent as it was exported.</p>
      </div>
    </form>
  );
}

function SettingField({ s, raw, onChange }: { s: WorkflowSetting; raw: Raw; onChange: (v: Raw) => void }) {
  const label = settingLabel(s), where = `${s.classType}, node ${s.node}, input ${s.input}`;
  if (s.kind === 'boolean') {
    return (
      <label className="lp-check s2" title={where}>
        <span className="lp-check-row">
          <input type="checkbox" checked={raw === true} onChange={(e) => onChange(e.target.checked)} /> {label}
        </span>
      </label>
    );
  }
  if (s.kind === 'string') {
    return s.long ? (
      <Field label={label} span="s6" title={where}>
        <textarea className="input" rows={Math.min(8, Math.max(3, String(raw).split('\n').length + 1))} value={String(raw)} onChange={(e) => onChange(e.target.value)} />
      </Field>
    ) : (
      <Field label={label} span="s3" title={where}>
        <input className="input" value={String(raw)} onChange={(e) => onChange(e.target.value)} />
      </Field>
    );
  }
  const number = <input className="input" type="number" step={s.kind === 'int' ? 1 : 'any'} value={String(raw)} aria-label={label} onChange={(e) => onChange(e.target.value)} />;
  if (s.kind === 'int' && SEEDS.includes(s.input)) {
    return (
      <div className="lp-field s2" title={where}>
        <span className="lp-cap">
          {label}
          <button type="button" className="ide-link lp-flag" onClick={() => onChange(String(Math.floor(Math.random() * 2 ** 48)))}>
            New seed
          </button>
        </span>
        {number}
      </div>
    );
  }
  return (
    <Field label={label} span="s2" title={where}>
      {number}
    </Field>
  );
}

// ------------------------------------------------------------------------------------------------ the runs

/** A run's state in a few words. */
export function runStatus(r: MediaRunView, now: number): { text: string; tone?: 'sy-ok' | 'sy-bad' | 'sy-warn' | 'faint' } {
  if (r.state === 'running') return { text: `running, ${clockText((now - Date.parse(r.startedAt)) / 1000)}` };
  if (r.state === 'done') return { text: `done in ${secondsText(r.seconds ?? 0)}`, tone: 'sy-ok' };
  if (r.state === 'failed') return { text: 'failed', tone: 'sy-bad' };
  return { text: 'stopped', tone: 'sy-warn' };
}

function RunRow({ r, newest, now, busy, onCancel }: { r: MediaRunView; newest: boolean; now: number; busy?: string; onCancel?: (id: string) => void }) {
  const status = runStatus(r, now);
  const at = new Date(r.startedAt);
  return (
    <li className="pf-member" aria-label={`Run of ${r.workflowName} on ${r.profileName}`}>
      <div className="pf-member-head">
        <b>{r.workflowName}</b>
        <span className="faint">
          {' '}
          · {r.profileName} · {Number.isNaN(at.getTime()) ? r.startedAt : at.toLocaleString([], { hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' })}
        </span>
        <span className="grow" />
        <span className={status.tone} role="status">
          {status.text}
        </span>
      </div>
      {r.state === 'running' ? <CommitWarning message={r.commitWarning} /> : null}
      {r.state === 'running' ? (
        <p className="tiny">
          {`ComfyUI has the run; it is stopped at its ${r.limitMin}-minute limit if it is not done by then.`}{' '}
          <button type="button" className="ide-link" disabled={busy === `${r.id}:cancel`} onClick={() => onCancel?.(r.id)}>
            {busy === `${r.id}:cancel` ? 'Cancelling…' : 'Cancel'}
          </button>
        </p>
      ) : null}
      {r.failure ? <p className="sy-bad tiny">{r.failure}</p> : null}
      {r.detail ? <p className={r.state === 'stopped' ? 'sy-warn tiny' : 'faint tiny'}>{r.detail}</p> : null}
      {r.files.length ? (
        <>
          <div className={newest ? 'mv-results mv-newest' : 'mv-results'} aria-label="Result files">
            {r.files.map((f, i) => (
              <figure key={`${f.type}/${f.subfolder}/${f.filename}`} className="mv-result">
                {r.urls?.[i] && f.kind === 'image' ? <img src={r.urls[i]} alt={`${f.filename}, made by ${r.workflowName}`} loading="lazy" /> : null}
                {r.urls?.[i] && f.kind === 'video' ? <video src={r.urls[i]} controls preload="metadata" aria-label={`${f.filename}, made by ${r.workflowName}`} /> : null}
                <figcaption className="tiny">
                  <code className="sy-path" title={f.path ?? f.filename}>
                    {f.path ?? f.filename}
                  </code>
                  {f.type === 'temp' ? <span className="faint"> · a preview, kept in ComfyUI&apos;s temp folder until it restarts</span> : null}
                </figcaption>
              </figure>
            ))}
          </div>
          {r.viewNote ? <p className="faint tiny">{r.viewNote}</p> : null}
        </>
      ) : r.state === 'done' ? (
        <p className="faint tiny">ComfyUI finished without naming a file: the workflow may have no save or preview node.</p>
      ) : null}
      {r.settings.length ? (
        <details className="mv-used">
          <summary className="faint tiny">Settings used</summary>
          <dl className="sy-dl mv-facts">
            {r.settings.map((s) => (
              <SettingUsed key={`${s.node}/${s.input}`} label={s.label} value={s.value} />
            ))}
          </dl>
        </details>
      ) : null}
    </li>
  );
}

function SettingUsed({ label, value }: { label: string; value: SettingValue }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{typeof value === 'boolean' ? (value ? 'on' : 'off') : String(value)}</dd>
    </>
  );
}

// ------------------------------------------------------------------------------------------------ the workflows

function WorkflowRow({ w, busy, onSave, onRemove }: { w: MediaWorkflowView; busy?: string; onSave?: GenerateTabProps['onSave']; onRemove?: (id: string) => void }) {
  const [mode, setMode] = useState<'settings' | 'rename' | 'remove'>();
  const [name, setName] = useState(w.name);
  const [problem, setProblem] = useState<string>();
  const on = w.settings.filter((s) => s.exposed).length;
  const rename = () => {
    setProblem(undefined);
    void onSave?.(w.id, { name: name.trim() })?.then(() => setMode(undefined), (err: Error) => setProblem(err.message));
  };
  return (
    <li className="pf-member" aria-label={`Workflow ${w.name}`}>
      <div className="pf-member-head">
        <b>{w.name}</b>
        <span className="faint">
          {' '}
          · {w.nodes} {w.nodes === 1 ? 'node' : 'nodes'} · added {relTime(w.addedAt)}
        </span>
        <span className="grow" />
        <span className="faint">{`${on} of ${w.settings.length + (w.settingsMore ?? 0)} settings on the form`}</span>
      </div>
      {mode === 'settings' ? <WorkflowSettings w={w} busy={busy} onSave={onSave} onDone={() => setMode(undefined)} /> : null}
      {mode === 'rename' ? (
        <form className="lp-inline mv-rename" aria-label={`Rename ${w.name}`} onSubmit={(e) => (e.preventDefault(), rename())}>
          <input className="input" value={name} maxLength={80} aria-label="New name" onChange={(e) => setName(e.target.value)} />
          <button type="submit" className="btn sm primary" disabled={!!busy || !name.trim() || name.trim() === w.name}>
            {busy === `${w.id}:save` ? 'Saving…' : 'Rename'}
          </button>
          <button type="button" className="btn sm ghost" onClick={() => (setMode(undefined), setName(w.name), setProblem(undefined))}>
            Cancel
          </button>
        </form>
      ) : null}
      {problem ? <p className="sy-bad" role="alert">{problem}</p> : null}
      {mode !== 'settings' && mode !== 'rename' ? (
        <p>
          <button type="button" className="ide-link" disabled={!!busy} onClick={() => setMode('settings')}>
            Settings
          </button>{' '}
          <button type="button" className="ide-link" disabled={!!busy} onClick={() => setMode('rename')}>
            Rename
          </button>{' '}
          {mode === 'remove' ? (
            <>
              <button type="button" className="ide-link" disabled={!!busy} onClick={() => (setMode(undefined), onRemove?.(w.id))}>
                Forget this workflow
              </button>{' '}
              <button type="button" className="ide-link" onClick={() => setMode(undefined)}>
                Keep it
              </button>
              <span className="faint tiny"> Runs already made keep their record and files.</span>
            </>
          ) : (
            <button type="button" className="ide-link" disabled={!!busy} onClick={() => setMode('remove')}>
              Remove
            </button>
          )}
        </p>
      ) : null}
    </li>
  );
}

const preview = (s: WorkflowSetting) => {
  const v = typeof s.value === 'boolean' ? (s.value ? 'on' : 'off') : String(s.value).replace(/\s+/g, ' ');
  return v.length > 90 ? `${v.slice(0, 90)}…` : v || '(empty)';
};

/** Tick which plain inputs the form exposes, each with an optional label; grouped by node as the graph has them. Creative
 * Studio's Edit settings on an own workflow's card opens this same ticking, with its own first line (`lead`). */
export function WorkflowSettings({ w, busy, onSave, onDone, lead }: { w: MediaWorkflowView; busy?: string; onSave?: GenerateTabProps['onSave']; onDone: () => void; lead?: string }) {
  const [ticks, setTicks] = useState<Record<string, { on: boolean; label: string }>>(() => Object.fromEntries(w.settings.map((s) => [JSON.stringify([s.node, s.input]), { on: s.exposed, label: s.label ?? '' }])));
  useEffect(() => setTicks(Object.fromEntries(w.settings.map((s) => [JSON.stringify([s.node, s.input]), { on: s.exposed, label: s.label ?? '' }]))), [w]);
  const [problem, setProblem] = useState<string>();
  const nodes: Array<{ node: string; head: WorkflowSetting; settings: WorkflowSetting[] }> = [];
  for (const s of w.settings) {
    const last = nodes[nodes.length - 1];
    if (last?.node === s.node) last.settings.push(s);
    else nodes.push({ node: s.node, head: s, settings: [s] });
  }
  const k = (s: WorkflowSetting) => JSON.stringify([s.node, s.input]);
  const count = Object.values(ticks).filter((t) => t.on).length;
  const save = () => {
    setProblem(undefined);
    const settings = w.settings.filter((s) => ticks[k(s)]?.on).map((s) => ({ node: s.node, input: s.input, ...(ticks[k(s)]!.label.trim() ? { label: ticks[k(s)]!.label.trim() } : {}) }));
    void onSave?.(w.id, { settings })?.then(onDone, (err: Error) => setProblem(err.message));
  };
  return (
    <form className="lp-form" aria-label={`Settings of ${w.name}`} onSubmit={(e) => (e.preventDefault(), save())}>
      <div className="lp-sec">
        <p className="faint tiny">{lead ?? 'Tick the inputs the Generate form shows. Each is a plain value found in the workflow (a link to another node is never offered), and a run changes only those, each kept in its own type.'}</p>
        {nodes.length ? (
          nodes.map((g) => (
            <div key={g.node} className="mv-node" role="group" aria-label={`${g.head.title ?? g.head.classType}, node ${g.node}`}>
              <div className="mv-node-head">
                <b>{g.head.title ?? g.head.classType}</b>{' '}
                <span className="faint tiny">
                  {g.head.classType} · node {g.node}
                </span>
              </div>
              {g.settings.map((s) => {
                const t = ticks[k(s)] ?? { on: false, label: '' };
                return (
                  <div key={k(s)} className="mv-set">
                    <label className="lp-check-row">
                      <input type="checkbox" checked={t.on} onChange={(e) => setTicks((m) => ({ ...m, [k(s)]: { ...t, on: e.target.checked } }))} /> <code>{s.input}</code>
                      <span className="faint tiny">{s.kind === 'int' ? 'whole number' : s.kind === 'float' ? 'number' : s.kind === 'boolean' ? 'on or off' : 'text'}</span>
                    </label>
                    <span className="faint tiny mv-set-value" title={typeof s.value === 'string' ? s.value.slice(0, 2000) : String(s.value)}>
                      {preview(s)}
                    </span>
                    {t.on ? <input className="input" value={t.label} maxLength={60} placeholder={`${s.title ?? s.classType} · ${s.input}`} aria-label={`Label for ${s.input} of node ${s.node}`} onChange={(e) => setTicks((m) => ({ ...m, [k(s)]: { ...t, label: e.target.value } }))} /> : <span />}
                  </div>
                );
              })}
            </div>
          ))
        ) : (
          <p className="faint tiny">This workflow has no plain inputs to expose: every input is a link to another node.</p>
        )}
        {w.settingsMore ? <p className="faint tiny">And {w.settingsMore} more plain inputs, not listed: at most 2,000 are.</p> : null}
      </div>
      <div className="lp-sec lp-end">
        {problem ? <p className="sy-bad" role="alert">{problem}</p> : null}
        <div className="lp-foot">
          <button type="submit" className="btn sm primary" disabled={!!busy}>
            {busy === `${w.id}:save` ? 'Saving…' : 'Save'}
          </button>
          <button type="button" className="btn sm ghost" onClick={onDone}>
            Cancel
          </button>
          <span className="faint tiny">{`${count} ticked`}</span>
        </div>
      </div>
    </form>
  );
}

function AddWorkflow({ busy, onAdd }: { busy?: string; onAdd?: GenerateTabProps['onAdd'] }) {
  const [name, setName] = useState('');
  const [text, setText] = useState('');
  const [file, setFile] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const pick = (f: File | undefined) => {
    setProblem(undefined);
    if (!f) return;
    if (f.size > WORKFLOW_MAX_BYTES) { setProblem(`${f.name} is larger than 1 MB, the most Lattice Aspect takes.`); return; }
    void f.text().then((t) => {
      setText(t);
      setFile(`${f.name}, ${Math.max(1, Math.round(f.size / 1024))} KB`);
      if (!name.trim()) setName(f.name.replace(/\.json$/i, '').slice(0, 80));
    }, (err: Error) => setProblem(`${f.name} could not be read: ${err.message}`));
  };
  const submit = () => {
    setProblem(undefined);
    const checked = parseWorkflowText(text);
    if ('problem' in checked) { setProblem(checked.problem); return; }
    if (!name.trim()) { setProblem('Give the workflow a name.'); return; }
    void onAdd?.(name.trim(), text)?.then(() => (setName(''), setText(''), setFile(undefined)), (err: Error) => setProblem(err.message));
  };
  return (
    <div className="sy-na" aria-label="Add a workflow">
      <h4>Add a workflow</h4>
      <form className="lp-form" aria-label="Add a workflow in API format" onSubmit={(e) => (e.preventDefault(), submit())}>
        <Section>
          <Field label="Name" span="s3">
            <input className="input" value={name} maxLength={80} placeholder="such as Video, 2 seconds" onChange={(e) => setName(e.target.value)} />
          </Field>
          <div className="lp-field s3">
            <span className="lp-cap">File</span>
            <span className="lp-inline mv-file">
              <label className="btn sm">
                Choose a .json file
                <input type="file" accept=".json,application/json" className="lc-file-input" aria-label="Choose a workflow file" onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ''; }} />
              </label>
              <span className="faint tiny">{file ?? 'or paste its text below'}</span>
            </span>
          </div>
          <Field label={file ? `Its text (read from ${file})` : 'Or paste its text'} span="s6">
            <textarea className="input" rows={5} value={text} placeholder='{"3": {"class_type": "KSampler", "inputs": {"seed": 42, …}}, …}' onChange={(e) => (setText(e.target.value), setFile(undefined))} />
          </Field>
        </Section>
        <div className="lp-sec lp-end">
          <p className="faint tiny">The workflow is kept as data, exactly as exported (at most 1 MB and 500 nodes): nothing in it runs until you click Generate. A workflow saved from the editor in its normal form is not the API format and is refused.</p>
          {problem ? <p className="sy-bad" role="alert">{problem}</p> : null}
          <div className="lp-foot">
            <button type="submit" className="btn sm primary" disabled={!!busy || !text.trim()}>
              {busy === 'workflow' ? 'Adding…' : 'Add'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}

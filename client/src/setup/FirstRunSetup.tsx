import { SetupAccount } from '../agents/AccountRoute';
import { GitSetup } from './GitSetup';
import { SetupHome } from './SetupHome';
import { desktopAppLine, openSetupTerminal, signInFor, useProjectFolder } from './ToolSignIn';
import { useClaudeApp } from './newcomer-choices';
import { moduleOn } from '../modules';
import { useEffect, useState } from 'react';
import { ArrowLeft, ArrowRight, BookOpen, Bot, CircleCheck, CircleDashed, Cpu, FolderKanban, Sparkles } from 'lucide-react';
import type { RuntimeDetectionReport, RuntimeStatus } from '@shared/runtime-contract';
import { localModelsLine, SUPPORTED_TOOLS, type SetupStatus, type SetupVaultInput, type SetupVaultResult } from '@shared/setup';
import { Modal } from '../components/ui';
import { api } from '../api';
import { useApp } from '../store';
import { useRuntimeDetection } from '../agents/runtimes';
import { useWorkspaces } from '../workspaces/store';
import { wsApi } from '../workspaces/api';
import { FolderField } from './FolderField';
import { setupApi } from './api';
import '../styles/setup.css';

/**
 * The first-run setup (upgrade plan 5.3, 2026-11-10). The owner: "a completely modular and/or one-click solution for
 * someone who is fairly new to AI and needs a way to get organized quickly and start working on their projects". A new
 * install has no notes folder, no project and no model server; this joins the pieces that exist into one guided start,
 * before the interface tour (GettingStarted), which it offers at the end as a choice.
 *
 * Steps, each skippable and each saying in plain words what it is for: your notes (an existing folder, or a starter one
 * made in an empty folder), your AI coding tools (what detection found, and each vendor's own sign-in command; it never
 * signs in), local models (only when the PC has a graphics card of its own or a model server; a link, no setup), your
 * first project, and a summary. Nothing is written until a step is confirmed, and every change goes through a guarded
 * route: the notes folder and the ending through /api/setup (page key and approval token), the project through the
 * existing projects route. Going back never undoes a saved step, and the step says so.
 */

export type StepId = 'notes' | 'tools' | 'local' | 'project' | 'done';
export const STEP_TITLES: Record<StepId, string> = { notes: 'Your notes', tools: 'Your AI tools', local: 'Local models', project: 'Your first project', done: 'All set' };
const STEP_ICONS: Record<StepId, typeof BookOpen> = { notes: BookOpen, tools: Bot, local: Cpu, project: FolderKanban, done: Sparkles };

/** The steps in order; local models only when there is something to say about them. */
export const stepsFor = (local: boolean): StepId[] => ['notes', 'tools', ...(local ? (['local'] as const) : []), 'project', 'done'];

export interface SetupSaved {
  notes?: SetupVaultResult;
  project?: { id: string; name: string; rootPath?: string };
}

/** The AI coding tools among the detection rows: local model servers belong to the local models step. */
export const codingTools = (d?: RuntimeDetectionReport): RuntimeStatus[] => (d?.runtimes ?? []).filter((r) => !r.key.startsWith('local-'));

const SIGNED: Record<RuntimeStatus['signedIn'], string> = { yes: 'signed in', no: 'not signed in', unknown: 'sign-in unknown', 'not-needed': 'no sign-in needed' };

export interface SetupViewProps {
  steps: StepId[];
  at: number;
  saved: SetupSaved;
  skipped: StepId[];
  status?: SetupStatus;
  notes: SetupVaultInput;
  onNotes?: (n: SetupVaultInput) => void;
  project: { name: string; folder: string };
  onProject?: (p: { name: string; folder: string }) => void;
  detection?: RuntimeDetectionReport;
  detectionError?: string;
  checking?: boolean;
  onCheckAgain?: () => void;
  /** Only when the app's Terminal can start: it needs a project's folder. */
  onOpenTerminal?: () => Promise<boolean>;
  /** The Claude desktop app was found on this PC. */
  claudeApp?: boolean;
  localLine?: string;
  /** The beginner's view is on: the first screen comes next (upgrade plan 5.4). */
  beginner?: boolean;
  onOpenLocal?: () => void;
  busy?: boolean;
  /** The last refusal for this step, as the service said it. */
  error?: string;
  onStep?: (n: number) => void;
  onSave?: () => void;
  onSkip?: () => void;
  onDismiss?: () => void;
  onFinish?: (tour: boolean) => void;
}

/** The step's content (tests render it directly; the Modal draws through a portal). */
export function SetupBody(p: SetupViewProps) {
  const id = p.steps[Math.min(Math.max(p.at, 0), p.steps.length - 1)]!;
  const Icon = STEP_ICONS[id];
  const savedHere = id === 'notes' ? !!p.saved.notes : id === 'project' ? !!p.saved.project : false;
  return (
    <div className="sw-guide su-setup" data-step={id}>
      <div className="sw-tour-head">
        <span className="sw-guide-icon" aria-hidden>
          <Icon size={18} />
        </span>
        <h2>{STEP_TITLES[id]}</h2>
        {id === 'notes' || id === 'project' ? (
          <span className={`sw-guide-state${savedHere ? ' ok' : ''}`}>
            {savedHere ? <><CircleCheck size={13} /> Saved</> : <><CircleDashed size={13} /> Optional</>}
          </span>
        ) : null}
      </div>
      {p.status?.gitAvailable === false && (id === 'notes' || id === 'tools') ? <GitSetup problem={p.status.gitProblem} /> : null}
      {id === 'notes' ? <NotesStep {...p} /> : id === 'tools' ? <ToolsStep {...p} /> : id === 'local' ? <LocalStep {...p} /> : id === 'project' ? <ProjectStep {...p} /> : <DoneStep {...p} />}
      {p.error ? <p className="sy-bad su-error" role="alert">Not saved: {p.error}</p> : null}
    </div>
  );
}

function NotesStep({ notes, onNotes, saved, status, busy }: SetupViewProps) {
  const current = status?.vault.saved ?? status?.vault.path;
  return (
    <>
      <p>A notes folder holds what you know about your work, as plain text notes that you, the app and your AI tools can all read. It’s optional.</p>
      {saved.notes ? (
        <p className="su-saved">
          <b>Saved:</b> <span className="mono">{saved.notes.path}</span>. {saved.notes.message} Going back doesn’t undo this. Saving another folder replaces it.
        </p>
      ) : current ? (
        <p className="faint small">A notes folder is already set: <span className="mono">{current}</span>. Saving another replaces it from the next start, and the old setting is kept in a backup copy.</p>
      ) : null}
      <div className="seg" role="group" aria-label="Notes folder">
        <button aria-pressed={notes.kind === 'existing'} disabled={busy} onClick={() => onNotes?.({ ...notes, kind: 'existing' })}>Use a folder I have</button>
        <button aria-pressed={notes.kind === 'starter'} disabled={busy} onClick={() => onNotes?.({ ...notes, kind: 'starter' })}>Make a starter folder</button>
      </div>
      <FolderField label={notes.kind === 'existing' ? 'Your notes folder' : 'An empty folder for the starter notes'} value={notes.folder} disabled={busy}
        placeholder={notes.kind === 'existing' ? 'C:\\Users\\you\\Documents\\Notes' : 'C:\\Users\\you\\Documents\\My notes'} onChange={folder => onNotes?.({ ...notes, folder })} />
      <p className="faint small">{notes.kind === 'existing' ? 'Any folder of notes works, including an Obsidian vault. The app reads it and changes nothing in it.' : 'Choose an empty folder, or a new one. The app writes four short notes there that explain where things go.'}</p>
    </>
  );
}

function ToolsStep({ detection, detectionError, checking, onCheckAgain, onOpenTerminal, claudeApp }: SetupViewProps) {
  const tools = codingTools(detection), found = tools.filter((t) => t.installed);
  return (
    <>
      <p>AI coding tools are programs that read and write code with you, such as Claude Code or Codex. The app works with the ones already on this PC and asks each whether it is signed in. It never signs in for you.</p>
      {detectionError ? <p className="sy-bad" role="alert">The tools could not be checked: {detectionError}</p> : null}
      {!detection && !detectionError ? <p className="faint">Looking for AI coding tools on this PC…</p> : null}
      {detection && found.length ? (
        <ul className="su-tools" aria-label="AI coding tools found">
          {found.map((t) => (
            <li key={t.key}>
              <div className="su-tool-head">
                <b>{t.key === 'antigravity' ? 'Gemini' : t.key === 'opencode' ? 'OpenCode' : t.label}</b>
                <span className="faint small">{t.version ?? 'found'}</span>
                <span className="grow" />
                <span className={t.signedIn === 'yes' ? 'sy-ok' : t.signedIn === 'no' ? 'sy-warn' : 'faint'}>{SIGNED[t.signedIn]}</span>
              </div>
              {(t.key === 'claude' || t.key === 'codex') && t.signedIn === 'yes' ? <SetupAccount provider={t.key} /> : null}
              {signInFor(t, onOpenTerminal)}
              {t.signedIn === 'unknown' && t.signInCommand ? <p className="faint tiny">The app can’t check this tool. If it isn’t signed in, run <code>{t.signInCommand}</code> in a terminal.</p> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {detection && !found.length ? (
        <>
          <p>No AI coding tools were found on this PC. You can finish the setup without one and add one later. The app works with these. Each link opens the maker’s install page:</p>
          <p>{desktopAppLine(!!claudeApp)}</p>
          <ul className="su-supported" aria-label="Supported AI coding tools">
            {SUPPORTED_TOOLS.map((t) => (
              <li key={t.key}>
                <a href={t.url} target="_blank" rel="noreferrer">{t.name}</a> <span className="faint small">{t.what}</span>
              </li>
            ))}
          </ul>
          <p className="faint small">After installing one, click Check again.</p>
        </>
      ) : null}
      {onCheckAgain ? (
        <div className="sw-tour-actions">
          <button className="btn sm ghost" onClick={onCheckAgain} disabled={checking}>{checking ? 'Checking…' : 'Check again'}</button>
        </div>
      ) : null}
    </>
  );
}

function LocalStep({ localLine, onOpenLocal }: SetupViewProps) {
  return (
    <>
      <p>Local models are AI models that run on this PC’s graphics card instead of a company’s servers. Nothing is set up here. You can come back to it any time.</p>
      <p className="su-line">{localLine}</p>
      {onOpenLocal ? (
        <div className="sw-tour-actions">
          <button className="btn sm ghost" onClick={onOpenLocal}>Open Local models</button>
          <span className="faint small">In the navigation, under Local models.</span>
        </div>
      ) : null}
    </>
  );
}

function ProjectStep({ project, onProject, saved, busy }: SetupViewProps) {
  return (
    <>
      <p>A project is a folder you work in, such as a website, an app or a piece of writing. Adding it lets the app group your AI conversations, notes and to-dos by project.</p>
      {saved.project ? (
        <p className="su-saved">
          <b>Saved:</b> {saved.project.name}{saved.project.rootPath ? <> (<span className="mono">{saved.project.rootPath}</span>)</> : null}. Going back doesn’t undo this. Saving again adds another project.
        </p>
      ) : null}
      <label className="su-field">
        <span>Its name</span>
        <input className="input" placeholder="My website" maxLength={200} value={project.name} disabled={busy} onChange={(e) => onProject?.({ ...project, name: e.target.value })} />
      </label>
      <FolderField label="Its folder" value={project.folder} placeholder="C:\Users\you\Projects\my-website" disabled={busy} onChange={folder => onProject?.({ ...project, folder })} />
      <p className="faint small">Choose an existing folder, or make a new one in Browse. The app reads it and changes nothing in it.</p>
    </>
  );
}

/** What the setup set up and what it skipped, step by step. */
export function setupSummary(p: Pick<SetupViewProps, 'steps' | 'saved' | 'skipped' | 'detection' | 'localLine'>): Array<{ step: StepId; done: boolean; text: string }> {
  const tools = codingTools(p.detection).filter((t) => t.installed), signed = tools.filter((t) => t.signedIn === 'yes');
  const out: Array<{ step: StepId; done: boolean; text: string }> = [];
  for (const step of p.steps) {
    if (step === 'notes') out.push({ step, done: !!p.saved.notes, text: p.saved.notes ? `Notes folder saved: ${p.saved.notes.path}. Restart Lattice Aspect once to read it.` : 'Notes folder: skipped. You can add one later.' });
    else if (step === 'tools') out.push({ step, done: signed.length > 0, text: !p.detection ? 'AI tools: not checked yet.' : tools.length ? `AI tools found: ${tools.map((t) => t.label).join(', ')}; ${signed.length ? `signed in: ${signed.map((t) => t.label).join(', ')}` : 'none signed in yet'}.` : 'AI tools: none found yet. You can add one later.' });
    else if (step === 'local') out.push({ step, done: false, text: `Local models: ${p.localLine ?? 'nothing found.'}` });
    else if (step === 'project') out.push({ step, done: !!p.saved.project, text: p.saved.project ? `First project registered: ${p.saved.project.name}.` : 'First project: skipped. Add one from Projects whenever you like.' });
  }
  return out;
}

function DoneStep(p: SetupViewProps) {
  const rows = setupSummary(p);
  return (
    <>
      {/* a fresh start lands on the beginner's first screen (upgrade plan 5.4), which takes Home's place */}
      <p>Here is what was set up. {p.beginner ? 'Next: back to the first screen, where you choose how to start.' : p.status?.due ? 'Next comes Home, with a few simple ways to start.' : 'Next comes Home, where your projects, conversations and to-dos will show.'}</p>
      <ul className="su-summary" aria-label="What was set up">
        {rows.map((r) => (
          <li key={r.step} className={r.done ? 'ok' : ''}>
            {r.done ? <CircleCheck size={13} aria-hidden /> : <CircleDashed size={13} aria-hidden />} {r.text}
          </li>
        ))}
      </ul>
      <p className="faint small">This setup is in Settings as “Set up again”. A short tour of the interface is there too.</p>
    </>
  );
}

/** The footer: the step dots, Back (or Skip the setup on the first step), and the step's own actions. */
export function SetupFooter(p: SetupViewProps) {
  const id = p.steps[Math.min(Math.max(p.at, 0), p.steps.length - 1)]!;
  const saves = id === 'notes' || id === 'project';
  const ready = id === 'notes' ? !!p.notes.folder.trim() : id === 'project' ? !!p.project.name.trim() && !!p.project.folder.trim() : true;
  return (
    <>
      <div className="sw-tour-dots grow" role="group" aria-label="Setup steps">
        {p.steps.map((s, i) => (
          <button key={s} className={i === p.at ? 'on' : i < p.at ? 'past' : ''} aria-label={`Step ${i + 1}: ${STEP_TITLES[s]}`} aria-current={i === p.at ? 'step' : undefined} disabled={p.busy} onClick={() => p.onStep?.(i)} />
        ))}
      </div>
      {p.at > 0 ? (
        <button className="btn ghost" disabled={p.busy} onClick={() => p.onStep?.(p.at - 1)} title="Saved steps stay saved">
          <ArrowLeft size={13} /> Back
        </button>
      ) : (
        <button className="btn ghost" disabled={p.busy} onClick={p.onDismiss}>Skip the setup</button>
      )}
      {id === 'done' ? (
        <>
          <button className="btn ghost" disabled={p.busy} onClick={() => p.onFinish?.(true)}>Take the interface tour</button>
          <button className="btn primary" data-autofocus disabled={p.busy} onClick={() => p.onFinish?.(false)}>Go to Home</button>
        </>
      ) : saves ? (
        <>
          <button className="btn ghost" disabled={p.busy} onClick={p.onSkip}>{(id === 'notes' ? p.saved.notes : p.saved.project) ? 'Continue' : 'Skip this step'}</button>
          <button className="btn primary" data-autofocus disabled={p.busy || !ready} onClick={p.onSave}>
            {p.busy ? 'Saving…' : 'Save and continue'} <ArrowRight size={13} />
          </button>
        </>
      ) : (
        <button className="btn primary" data-autofocus disabled={p.busy} onClick={p.onSkip}>
          Next <ArrowRight size={13} />
        </button>
      )}
    </>
  );
}

/** Opens the Local models panel (its own since 2026-11-22). With no workspace yet, an empty one is made first (a layout
 * action only). */
async function openLocalModels(): Promise<void> {
  const { dock } = await import('../workspaces/dock');
  if (dock.open('local-models')) return;
  if (useWorkspaces.getState().workspaces.length) return; // the last workspace is coming back and opens it (dock.open)
  if (!(await dock.createFromTemplate('empty', 'Local models'))) return;
  for (let i = 0; i < 10 && !dock.open('local-models'); i++) await new Promise((r) => setTimeout(r, 150));
}

/** The setup with its state and saves. `onEnd` is called once the ending was recorded; `tour` when the person chose it. */
export function FirstRunSetup({ onEnd, startAt, beginner }: { onEnd: (outcome: 'finished' | 'dismissed', tour: boolean) => void; /** The step it opens at (the beginner's first screen opens the AI tools step). */ startAt?: StepId; /** The beginner's view is on now (its first screen comes next). */ beginner?: boolean }) {
  const { detection, error: detectionError, checking, checkAgain } = useRuntimeDetection(true);
  const projectFolder = useProjectFolder(), claudeApp = useClaudeApp(detection);
  const [status, setStatus] = useState<SetupStatus>();
  const [localLine, setLocalLine] = useState<string>();
  const [home, setHome] = useState(!startAt);
  const [section, setSection] = useState<StepId>(startAt ?? 'notes');
  const [saved, setSaved] = useState<SetupSaved>({});
  const [skipped, setSkipped] = useState<StepId[]>([]);
  const [notes, setNotes] = useState<SetupVaultInput>({ kind: 'existing', folder: '' });
  const [project, setProject] = useState({ name: '', folder: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    let live = true;
    void setupApi.status().then((s) => live && setStatus(s), () => undefined);
    // only what is already known or a first reading; a module that is off answers 404 and the step stays hidden. Not asked
    // at all while the Local models module is off (upgrade plan 5.2)
    if (home || !moduleOn('local-models')) return () => { live = false; };
    const hw = wsApi.localHardware(false).then((r) => r.profile, () => undefined);
    const be = wsApi.localBackends().then((r) => r.report, () => undefined);
    void Promise.all([hw, be]).then(([profile, report]) => live && setLocalLine(localModelsLine(profile, report)));
    return () => { live = false; };
  }, [home]);

  const jobRunning = Object.values(status?.jobs ?? {}).some(job => job.state === 'running');
  useEffect(() => {
    if (!home || !jobRunning) return;
    let live = true, timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try { const next = await setupApi.status(); if (live) setStatus(next); }
      catch { /* Keep the last reported state until the owner can be reached again. */ }
      if (live) timer = setTimeout(() => void refresh(), 3000);
    }
    timer = setTimeout(() => void refresh(), 3000);
    return () => { live = false; clearTimeout(timer); };
  }, [home, jobRunning]);

  const steps = stepsFor(!!localLine);
  const at = Math.max(0, steps.indexOf(section));
  const id = steps[Math.min(at, steps.length - 1)]!;
  const go = (n: number) => { setError(undefined); setSection(steps[Math.min(Math.max(n, 0), steps.length - 1)]!); };
  const skip = () => { if (!(id === 'notes' ? saved.notes : id === 'project' ? saved.project : true)) setSkipped((s) => [...new Set([...s, id])]); go(at + 1); };

  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      if (id === 'notes') {
        const r = await setupApi.saveVault({ kind: notes.kind, folder: notes.folder.trim() });
        setSaved((s) => ({ ...s, notes: r }));
        void setupApi.status().then(setStatus, () => undefined);
      } else if (id === 'project') {
        const p = await api.createProject({ name: project.name.trim(), rootPath: project.folder.trim().replace(/^"(.*)"$/, '$1') });
        setSaved((s) => ({ ...s, project: { id: p.id, name: p.name, rootPath: p.rootPath } }));
        void useApp.getState().load();
        void setupApi.status().then(setStatus, () => undefined);
      }
      setSkipped((s) => s.filter((x) => x !== id));
      go(at + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const end = async (outcome: 'finished' | 'dismissed', tour: boolean) => {
    setBusy(true);
    setError(undefined);
    try {
      const ended = await setupApi.end(outcome);
      // a fresh start's first ending turns the beginner's view on (upgrade plan 5.4, server/setup/routes.ts)
      if (ended.beginner) useWorkspaces.getState().setPrefs({ beginner: ended.beginner });
      onEnd(outcome, tour);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  const close = () => { if (status?.state) onEnd(status.state.outcome, false); else void end('dismissed', false); };
  const terminal = async () => { const ok = await openSetupTerminal(); if (ok) close(); return ok; };
  if (home) return <SetupHome onOpenTerminal={projectFolder ? terminal : undefined} claudeApp={claudeApp} status={status} detection={detection} checking={checking} detectionError={detectionError} recheck={() => { checkAgain(); void setupApi.status().then(setStatus, () => undefined); }}
    onSection={next => { setError(undefined); setSection(next); setHome(false); }} outerError={error}
    onClose={close} />;
  const props: SetupViewProps = {
    beginner,
    steps, at, saved, skipped, status, notes, onNotes: setNotes, project, onProject: setProject, detection, detectionError, checking, onCheckAgain: checkAgain, onOpenTerminal: projectFolder ? terminal : undefined, claudeApp,
    localLine, onOpenLocal: () => void openLocalModels(), busy, error, onStep: go, onSave: () => void save(), onSkip: skip, onDismiss: () => void end('dismissed', false), onFinish: (tour) => void end('finished', tour),
  };
  return (
    <Modal
      title={<span className="sw-tour-title">Set up Lattice Aspect <span className="faint">· {Math.min(at, steps.length - 1) + 1} of {steps.length}</span></span>}
      onClose={() => { if (!busy) void end(id === 'done' ? 'finished' : 'dismissed', false); }}
      footer={<><button type="button" className="btn ghost" disabled={busy} onClick={() => setHome(true)}>Back to Set up</button><SetupFooter {...props} /></>}
    >
      <SetupBody {...props} />
    </Modal>
  );
}

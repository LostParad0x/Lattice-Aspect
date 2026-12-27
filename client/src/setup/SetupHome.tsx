import { boundedRead } from '../agents/bounded-read';
import { useEffect, useRef, useState } from 'react';
import type { RuntimeDetectionReport, RuntimeStatus } from '@shared/runtime-contract';
import type { SetupFeature, SetupStatus } from '@shared/setup';
import type { AccountRouteState } from '@shared/unified';
import { startingModel } from '@shared/cli-defaults';
import { RUNTIME_SHORT, type Starter } from '@shared/starters';
import { guideSetupChoice } from '@shared/guide-setup';
import { GUIDE_RUNTIMES } from '@shared/guide';
import { SetupAccount } from '../agents/AccountRoute';
import { managedApi, accountRouteChanged, useAccountRouteEpoch } from '../agents/managed-api';
import { Modal } from '../components/ui';
import { GuideConversation, StartGuide, useGuide } from '../guide/SetupGuide';
import { guideApi } from '../guide/api';
import { moduleOn } from '../modules';
import { landOnTeam } from '../workspaces/StartHere';
import { runtimeSlot, startersApi } from '../workspaces/StarterProject';
import { AgentOrb } from '../components/AgentOrb';
import { BookOpen, Boxes, FolderOpen, Mic, Images } from 'lucide-react';
import { dock } from '../workspaces/dock';
import { intoWorkspace } from '../workspaces/into-workspace';
import { useWorkspaces } from '../workspaces/store';
import { GitSetup } from './GitSetup';
import { setupApi } from './api';
import { useNewcomerChoices } from './newcomer-choices';
import { desktopAppLine, signInFor } from './ToolSignIn';

const featureName: Record<SetupFeature, string> = { 'local-models': 'local model', voice: 'voice', 'local-media': 'pictures and video' };
const jobState = { running: 'In progress', done: 'Setup job finished', failed: 'Needs attention', cancelled: 'Cancelled', stopped: 'Stopped' } as const;
type Personal = 'claude' | 'codex';
type GuideAction = Personal | 'choose';
const accountId = (provider: Personal) => provider === 'claude' ? 'subscription' : 'chatgpt';

function toolState(r: RuntimeStatus): string {
  if (!r.installed) return 'Not found';
  if (r.key === 'local-strata') {
    if (r.localServerState === 'running') return 'Running';
    if (r.localServerState === 'not-running') return 'Set up · not running';
    return 'Configured · status unknown';
  }
  return r.signedIn === 'yes' ? 'Signed in' : r.signedIn === 'no' ? 'Sign-in needed' : r.signedIn === 'not-needed' ? 'Ready' : 'Sign-in unknown';
}

export function readySubscription(route: AccountRouteState, detected: RuntimeDetectionReport | undefined): boolean {
  const found = detected?.runtimes.find(r => r.key === route.provider);
  if (!found?.installed || found.signedIn !== 'yes') return false;
  if (route.provider === 'codex' && found.method !== 'ChatGPT') return false;
  const id = accountId(route.provider);
  return (!route.current || route.current.id === id) && route.choices.some(c => c.id === id && c.available);
}

const toolName = (r: RuntimeStatus) => r.key === 'antigravity' || r.key === 'opencode' ? RUNTIME_SHORT[r.key] : r.label;

/** The AI tools on this PC, each with its state and, when it needs a sign-in, how to do it right there. */
export function FoundTools({ tools, onOpenTerminal }: { tools: readonly RuntimeStatus[]; onOpenTerminal?: () => Promise<boolean> }) {
  return <ul className="su-tools" aria-label="AI tools">
    {tools.map(r => <li key={r.key}>
      <div className="su-tool-head">
        <AgentOrb slot={runtimeSlot(r.key)} tone="idle" size={24} />
        <b>{toolName(r)}</b><span className="faint">{toolState(r)}</span>
      </div>
      {(r.key === 'claude' || r.key === 'codex') && r.signedIn === 'yes' ? <SetupAccount provider={r.key} /> : null}
      {signInFor(r, onOpenTerminal)}
    </li>)}
  </ul>;
}

export function SetupHome({ status, detection, checking, detectionError, recheck, onSection, onClose, outerError, onOpenTerminal, claudeApp }: {
  /** Given only when the app's Terminal can start (it needs a project's folder); it closes the setup. */ onOpenTerminal?: () => Promise<boolean>;
  /** The Claude desktop app was found on this PC. */ claudeApp?: boolean;
  outerError?: string; status?: SetupStatus; detection?: RuntimeDetectionReport; checking: boolean; detectionError?: string;
  recheck: () => void; onSection: (section: 'notes' | 'tools' | 'project') => void; onClose: () => void;
}) {
  const [screen, setScreen] = useState<'home' | 'choose' | 'chat'>('home');
  const { view, setView, reload, error: guideError } = useGuide(screen !== 'home');
  const { choices, localModel } = useNewcomerChoices(detection);
  const epoch = useAccountRouteEpoch();
  const [accounts, setAccounts] = useState<Partial<Record<Personal, AccountRouteState>>>({});
  const [starters, setStarters] = useState<{ starters: readonly Starter[]; folderRoot: string }>();
  const [installChoice, setInstallChoice] = useState<Personal>();
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [prompt, setPrompt] = useState<GuideAction>();
  const [forAction, setForAction] = useState<GuideAction>();
  const response = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (prompt || (forAction && error)) response.current?.scrollIntoView({ block: 'nearest' });
  }, [prompt, forAction, error]);
  // the install steps open under the choice, which on a laptop is the bottom of the window: bring them into view (2026-12-23)
  const steps = useRef<HTMLElement>(null);
  useEffect(() => { if (installChoice) steps.current?.scrollIntoView({ block: 'nearest' }); }, [installChoice]);
  const locked = useRef(false);
  const keys = useRef<Partial<Record<Personal, string>>>({});
  useEffect(() => {
    let live = true;
    void boundedRead(managedApi.accountRoutes(), 'Account choices took too long. Click Check again.').then(routes => { if (live) setAccounts(routes); }, () => { if (live) setError('Account choices could not be read. Click Check again.'); });
    return () => { live = false; };
  }, [detection, epoch]);
  useEffect(() => {
    let live = true;
    void startersApi.info().then(list => { if (live) setStarters(list); }).catch(() => undefined);
    return () => { live = false; };
  }, []);
  async function act(work: () => Promise<void>, action?: GuideAction) {
    if (locked.current) return;
    locked.current = true; setBusy(true); setError(''); setForAction(action); setPrompt(undefined);
    try { await work(); } catch (e) { setError((e as Error).message); }
    finally { locked.current = false; setBusy(false); }
  }
  async function enable(action: GuideAction, confirm: boolean) {
    if (view?.offered) return true;
    const beginner = await setupApi.enableGuide(confirm);
    if ('needsConfirmation' in beginner) {
      setPrompt(action);
      return false;
    }
    useWorkspaces.getState().setPrefs({ beginner });
    await reload();
    return true;
  }
  function start(action: GuideAction, confirm = false) {
    if (action === 'choose' && !choices.length) { onSection('tools'); return; }
    void act(async () => {
      if (action !== 'choose') await prepare(action, confirm);
      else if (await enable(action, confirm)) setScreen('choose');
    }, action);
  }
  function feedback(action: GuideAction) {
    if (prompt === action) return <div ref={response} className="su-confirm-guide" role="group" aria-label="Turn on the beginner’s view">
      <p role="status">The guide uses the beginner’s view. Turn it on and {action === 'choose' ? 'choose a tool' : 'start'}?</p>
      <button type="button" className="btn primary" disabled={busy} onClick={() => start(action, true)}>{action === 'choose' ? 'Turn on and choose' : 'Turn on and start'}</button>
      <button type="button" className="btn ghost" disabled={busy} onClick={() => setPrompt(undefined)}>Cancel</button>
    </div>;
    if (forAction !== action) return null;
    if (busy) return <p role="status">Preparing your selection…</p>;
    return error ? <div ref={response} role="alert">{error}</div> : null;
  }
  async function prepare(provider: Personal, confirm: boolean) {
    const route = (await boundedRead(managedApi.accountRoutes(), 'Account choices took too long. Click Check again.'))[provider];
    if (!readySubscription(route, detection)) throw new Error('This account choice changed. Click Check again.');
    const access = await boundedRead(managedApi.access(provider), 'The access check took too long. Click Check again.');
    if (!access.modes.some(m => m.mode === 'restricted' && m.available)) throw new Error('This tool can’t be kept to its folder on this PC. Choose another tool to see what access it has.');
    if (!await enable(provider, confirm)) return;
    const expectedSubscription = accountId(provider);
    if (!route.current) { await managedApi.chooseAccountRoute(provider, expectedSubscription); accountRouteChanged(); }
    const catalog = await boundedRead(managedApi.catalog(provider), 'The tool took too long to list its models. Click Check again.'), model = startingModel(catalog);
    if (!model || catalog.unavailable) throw new Error(catalog.unavailable ?? 'The tool didn’t report a model. Choose another tool to pick a model.');
    const key = keys.current[provider] ??= crypto.randomUUID();
    const next = await guideApi.start({ key, runtime: provider, model, access: 'restricted', trust: true, expectedSubscription });
    delete keys.current[provider];
    setView(next); setScreen('chat');
  }
  async function panel(type: 'local-models' | 'voice' | 'local-media') {
    if (!(await intoWorkspace()) || !dock.open(type, type === 'local-models' ? { localTab: 'setup' } : type === 'local-media' ? { mediaMode: 'studio' } : { setup: '1' })) throw new Error('The setup section could not open. Try again.');
    onClose();
  }
  if (screen === 'chat' && view?.guide) return <GuideConversation onSetupOpened={onClose} externalError={error || guideError} view={view} setView={setView} reload={reload} choices={choices} starters={starters?.starters ?? []} folderRoot={starters?.folderRoot ?? ''} onClose={() => setScreen('home')}
    onEnd={() => void act(async () => { setView(await guideApi.end()); setScreen('home'); })} onSetAside={id => void act(async () => { setView(await guideApi.setAside(id)); setScreen('home'); })}
    onTeam={result => void landOnTeam(result).then(onClose)} onProject={id => void act(async () => { if (await intoWorkspace(id)) { dock.open('projects', { projectId: id }); onClose(); } })} />;
  if (screen === 'choose' && choices[0]) return <StartGuide checkAgain={recheck} choices={choices} choice={choices[0]} detection={detection} accounts={view?.accounts}
    onLocalSetup={moduleOn('local-models') && !localModel ? () => void act(() => panel('local-models')) : undefined}
    onClose={() => setScreen('home')} onStarted={next => { setView(next); setScreen('chat'); }} />;
  const found = detection?.runtimes.filter(r => r.installed) ?? [], missing = detection?.runtimes.filter(r => !r.installed) ?? [];
  const missingNames = new Intl.ListFormat('en', { type: 'conjunction' }).format(missing.map(toolName));
  // with none of the AI tools here yet, the question comes first: seven rows of "Not found" said nothing to act on (2026-12-23)
  const newcomer = !!detection && !found.length;
  const question = detection && (['claude', 'codex'] as const).some(p => !detection.runtimes.find(r => r.key === p)?.installed) ? <div>
      <p>Which subscription would you like to use?</p>
      <div className="su-next">
        {(['claude', 'codex'] as const).filter(p => !detection.runtimes.find(r => r.key === p)?.installed).map(p =>
          <button type="button" key={p} className="sh-card hm-glass su-pick" aria-pressed={installChoice === p} onClick={() => setInstallChoice(p)}>
            <AgentOrb slot={runtimeSlot(p)} tone="idle" size={24} />I use {p === 'claude' ? 'Claude' : 'ChatGPT'}
          </button>)}
      </div>
      {installChoice && !detection.runtimes.find(r => r.key === installChoice)?.installed ? <section ref={steps} className="su-steps" aria-label="Install an AI tool"><b>{guideSetupChoice(installChoice).label}</b>
        <p>{guideSetupChoice(installChoice).description}</p><a href={guideSetupChoice(installChoice).page} target="_blank" rel="noreferrer">Open maker’s install page</a>
        <p>After installing and signing in with the tool, click Check again.</p></section> : null}
    </div> : null;
  return <Modal title="Set up" onClose={() => { if (!busy) onClose(); }} footer={<button type="button" className="btn ghost" disabled={busy} onClick={onClose}>Explore the workspace</button>}>
    <div className="sw-guide su-setup su-home">
      <h2>Work with your AI</h2><p>Lattice Aspect brings your projects and AI teammates together on this PC.</p>
      {!detection && !detectionError ? <p role="status">Checking the usual places for AI tools and asking each tool whether you’re signed in…</p> : null}
      {newcomer ? <p>No AI tool was found on this PC yet. Start with the subscription you have.</p> : null}
      {newcomer || (claudeApp && question) ? <p>{desktopAppLine(!!claudeApp)}</p> : null}
      {newcomer ? question : null}
      {found.length > 0 && <FoundTools tools={found} onOpenTerminal={onOpenTerminal} />}
      {missing.length ? <p className="faint">{newcomer ? `Lattice Aspect also works with ${new Intl.ListFormat('en', { type: 'conjunction' }).format(missing.filter(r => r.key !== 'claude' && r.key !== 'codex').map(toolName))}.` : `Not found on this PC: ${missingNames}.`}</p> : null}
      {detectionError ? <p role="alert">{detectionError}</p> : null}
      {status && <ul className="su-tools" aria-label="Project setup">
        {status.gitAvailable && <li><div className="su-tool-head"><b>Git</b><span className="faint">Ready</span></div></li>}
        <li><div className="su-tool-head"><b>Notes</b><span className="faint">{!status.vault.saved && !status.vault.path ? 'No folder selected' : status.vault.saved && status.vault.saved !== status.vault.path ? 'Saved · restart needed' : status.vault.available ? 'Ready' : 'Folder unavailable'}</span></div></li>
        <li><div className="su-tool-head"><b>Projects</b><span className="faint">{status.projects} registered</span></div></li>
      </ul>}
      {status?.gitAvailable === false ? <GitSetup problem={status.gitProblem} onFound={recheck} /> : null}
      {view?.guide ? <button type="button" className="btn primary" onClick={() => setScreen('chat')}>Continue with {RUNTIME_SHORT[view.guide.runtime]}</button> : <>
        {(['claude', 'codex'] as const).filter(p => accounts[p] && readySubscription(accounts[p], detection)).map(provider => <div key={provider} className="sh-card hm-glass su-plan">
          <div className="sh-card-head"><AgentOrb slot={runtimeSlot(provider)} tone="idle" size={28} /><b>{provider === 'claude' ? 'Claude' : 'ChatGPT'} subscription</b></div>
          <p>Usage counts toward your {provider === 'claude' ? 'Claude' : 'ChatGPT'} plan. {GUIDE_RUNTIMES[provider].modes[0]!.says}</p>
          <button type="button" className="btn primary" disabled={busy || !view || status?.gitAvailable !== true} onClick={() => start(provider)}>Use my {provider === 'claude' ? 'Claude' : 'ChatGPT'} subscription</button>
          {feedback(provider)}
        </div>)}
        <button type="button" className="btn" disabled={busy} onClick={() => start('choose')}>Choose another tool</button>
        {feedback('choose')}
      </>}
      {newcomer ? null : question}
      <button type="button" className="btn ghost" disabled={busy || checking} onClick={() => { setPrompt(undefined); setForAction(undefined); setError(''); recheck(); void reload(); }}>Check again</button>
      {busy && !forAction ? <p role="status">Preparing your selection…</p> : null}
      {(!forAction && error) || outerError || guideError ? <p role="alert">{(!forAction && error) || outerError || guideError}</p> : null}
      <h3>What would you like to set up next?</h3><div className="su-next">
        <button type="button" className="sh-card hm-glass su-pick" onClick={() => onSection('notes')}><span className="sh-tile"><BookOpen size={18} /></span>Set up notes</button>
        <button type="button" className="sh-card hm-glass su-pick" onClick={() => onSection('project')}><span className="sh-tile"><FolderOpen size={18} /></span>Set up a project</button>
        {(Object.keys(featureName) as SetupFeature[]).filter(id => moduleOn(id)).map(id => {
          const job = status?.jobs?.[id];
          const label = job ? (job.state === 'done' ? 'Open ' : 'Continue ') + featureName[id] + ' setup' : id === 'local-models' ? 'Set up your own local model' : 'Set up ' + featureName[id];
          const Icon = id === 'local-models' ? Boxes : id === 'voice' ? Mic : Images;
          return <button key={id} type="button" className="sh-card hm-glass su-pick" disabled={busy} onClick={() => void act(() => panel(id))}>
            <span className="sh-tile"><Icon size={18} /></span>
            <span>{label}{job ? <small className="faint"> {jobState[job.state]}{job.step && job.state !== 'done' ? ' · ' + job.step : ''}</small> : null}</span>
          </button>;
        })}
      </div>
    </div>
  </Modal>;
}

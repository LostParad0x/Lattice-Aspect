import { NativeOpenCodeModels } from './NativeOpenCodeModels';
import { GUIDE_SETUP_TARGETS, guideSetupChoice, type GuideSetupTarget } from '@shared/guide-setup';
import { GitSetup } from '../setup/GitSetup';
import { intoWorkspace } from '../workspaces/into-workspace';
import { ReplyMarkdown } from '../components/ReplyMarkdown';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { diagnosticPrivacy } from '@shared/diagnostic-privacy';
import { ArrowRight, ArrowUp, BookOpen, Check, FolderOpen, MessagesSquare, RefreshCw, Rocket, Undo2, Upload } from 'lucide-react';
import { RUNTIME_KEYS, type RuntimeKey } from '@shared/runtimes';
import type { RuntimeDetectionReport } from '@shared/runtime-contract';
import { describeAccess } from '@shared/access';
import { OPENCODE_TRUSTED_DISCLOSURE, nativeOpenCodeModel, GUIDE_BUTTONS, GUIDE_RUNTIMES, GUIDE_STEP_TITLE, guideConfig, guideMode, isGuideYes, type GuideAccount, type GuideMode, type GuideStep, type GuideStepKind, type GuideView } from '@shared/guide';
import { RUNTIME_SHORT, backendOf, type RuntimeChoice, type Starter, type StarterResult, type TeamShape } from '@shared/starters';
import type { ManagedAction, ManagedEvent } from '@shared/unified';
import { Modal } from '../components/ui';
import { AgentOrb } from '../components/AgentOrb';
import { useApp } from '../store';
import { ApiError, type ApiError as ApiErrorType } from '../api';
import { managedApi, sessionQuery, useAccountRouteEpoch, useManaged } from '../agents/managed-api';
import { AccountRouteCard } from '../agents/AccountRoute';
import { moduleOn } from '../modules';
import { useManagedDraft } from '../agents/managed-draft';
import { managedRows, type MessageRow } from '../agents/steps';
import { ACTIVE_EXECUTION } from '../agents/send-records';
import { RequestCard } from '../agents/ManagedConversation';
import { PermissionsChips } from '../teams/permissions';
import { useAccessModes } from '../teams/access';
import { chipColumns } from '../workspaces/beginner';
import { AgentModel, StarterDialog, runtimeSlot, type Row, type SharedTeam, type TeamFormInput } from '../workspaces/StarterProject';
import { VaultSettings } from '../vault/VaultSettings';
import { ShownTexts } from '../share/ShareDialogs';
import { dock } from '../workspaces/dock';
import { openImport } from '../share/store';
import { guideApi } from './api';
import '../styles/setup-guide.css';

/**
 * The setup guide on Start here (upgrade plan, addition B; shared/guide.ts, server/guide). One glass band above the four
 * starting points, in the first screen's own look: before a guide exists it says what will start, on which tool and whose
 * account (read from the app's account routes, as the service's view gives it: a tool with no account it can run on is not
 * offered a Start that would be refused), and Start opens a short form (the account where one must be chosen first, the
 * model, the scope it runs with and the trust tick); once one exists, the
 * conversation opens in the same glass as a starter's dialog. Its first message is the app's own greeting; each step the
 * guide proposes is a card that says exactly what it will write and where, with Confirm, Not now and, once made, Undo. A
 * guide whose runtime cannot reach the app's tools says so, and the steps are buttons under the conversation (every guide
 * offers them under it too). The four starting points stay as they are, for anyone who would sooner click.
 *
 * Nothing here sends anything by itself: the guide's first turn is the newcomer's own first message, and every step is
 * written only on the newcomer's own Confirm, through the routes' own guards (server/guide/routes.ts).
 */

const SIGNED: Record<RuntimeChoice['signedIn'], string> = { yes: 'signed in', no: 'not signed in', unknown: 'sign-in unknown', 'not-needed': 'no sign-in needed' };
const REACH_WORDS = { tools: 'its steps come to you as cards', bridge: 'its steps come to you as cards', buttons: 'it talks you through each step, and the steps are buttons' } as const;
/** A guide must never leave "answering" on screen forever. This is a visible wait bound, not a transport timeout: runtime
 * custody remains authoritative and the person may still wait or end the guide safely. */
export const GUIDE_REPLY_WAIT_MS = 60_000;

/** The newest guide message's truthful, actionable state. A released, never-submitted custody record is decisive evidence
 * that no provider received it; every other delayed turn remains explicitly unknown rather than guessed at. */
export function guideReplyStatus(runtime: RuntimeKey, session: { execution: string; activeAction?: string }, actions: readonly ManagedAction[], custody: { actionId: string; state: string; submitted?: boolean } | undefined, now = Date.now(), events: ReadonlyArray<Pick<ManagedEvent, 'actionId' | 'kind' | 'text'> & Partial<Pick<ManagedEvent, 'sessionId' | 'generation' | 'detail' | 'sourceId'>>> = []): string | undefined {
  const action = [...actions].reverse().find((a) => a.kind === 'send');
  if (!action) return undefined;
  const own = events.filter(e => e.actionId === action.id && (!e.sessionId || e.sessionId === action.sessionId) && (!action.generation || e.generation === action.generation));
  if (own.some(e => e.kind === 'text' && e.text.trim())) return undefined;
  const ended = action.terminalResult;
  if (ended?.state === 'finished') return `${RUNTIME_SHORT[runtime]} finished without a written reply showing here. You can send a follow-up or end the guide.`;
  const released = custody?.actionId === action.id && custody.state === 'released' && custody.submitted === false;
  if (released || action.refusedBeforeInput || action.delivery === 'failed') {
    // Older adapters recorded stderr as plain diagnostic events. Structured timing, tool and startup notices are
    // independent of the refusal. Keep the recorded outcome even when the runtime's last diagnostic only adds context.
    const diagnostics = own.filter(e => e.kind === 'diagnostic' && e.text.trim()).reverse();
    const stderr = diagnostics.find(e => e.detail?.runtimeStderr === true);
    const diagnostic = (stderr ?? diagnostics.find(e => !e.detail && !e.sourceId))?.text.trim();
    const error = (released && action.delivery === 'unknown' ? undefined : action.error) ?? ended?.error;
    const outcome = error ?? (released ? 'The AI tool stopped before it accepted your message, so nothing was sent.' : 'Lattice Aspect couldn’t send your message.');
    const detail = diagnostic && !outcome.includes(diagnostic) ? ` ${stderr ? 'Last message from the AI tool' : 'Conversation notice'}: ${diagnosticPrivacy(diagnostic).slice(0, 800)}` : '';
    return `No reply from ${RUNTIME_SHORT[runtime]}. ${diagnosticPrivacy(outcome)}${detail} Your text is kept. To try again, end this guide and start a new one.`;
  }
  if (ended?.error && !action.error) return `No reply from ${RUNTIME_SHORT[runtime]}. ${ended.error} You can end the guide.`;
  if (['cancelled', 'held'].includes(action.delivery)) return `No reply from ${RUNTIME_SHORT[runtime]}. ${action.error ?? 'Lattice Aspect couldn’t send your message.'} Your text is kept. To try again, end this guide and start a new one.`;
  if (action.delivery === 'unknown') return `No reply from ${RUNTIME_SHORT[runtime]}. Lattice Aspect couldn’t confirm whether ${RUNTIME_SHORT[runtime]} received your message. Your text is kept. Don’t send it again until you decide whether to retry. You can end the guide safely.`;
  if ((['pending', 'transmitting', 'acknowledged'].includes(action.delivery) || session.activeAction === action.id) && now - Date.parse(action.createdAt) >= GUIDE_REPLY_WAIT_MS) return `Still waiting for a reply from ${RUNTIME_SHORT[runtime]}. Nothing has come back after a minute. You can keep waiting or end the guide safely.`;
  return undefined;
}
const STEP_ICON: Record<GuideStepKind, typeof BookOpen> = { 'vault-existing': FolderOpen, 'vault-starter': BookOpen, 'starter-project': Rocket, 'import-file': Upload, 'review-setup': Rocket };
const newKey = () => crypto.randomUUID().replace(/-/g, '');

/** What a confirmed team step made, as a starter's dialog reports it: read back from the guide's step (its result and what it made). */
export function madeResult(view: GuideView, stepId: string, input: Pick<TeamFormInput, 'name' | 'folder'>): StarterResult {
  const step = view.steps.find((s) => s.id === stepId), team = step?.made?.team;
  return { project: { id: step?.made?.projectId ?? '', name: input.name, rootPath: input.folder, made: true }, folder: { path: input.folder, made: false, readme: 'none' }, ...(team ? { team: { ...team, members: [], draft: false } } : {}), message: step?.result ?? '' };
}

/** Whose account a runtime would guide on: the service's answer from the app's account routes; a runtime without a route
 * runs on its own sign-in, as its row says. */
export function accountOf(view: Pick<GuideView, 'accounts'> | undefined, key: RuntimeKey): GuideAccount {
  return view?.accounts?.[key] ?? { ready: true, says: GUIDE_RUNTIMES[key].account, sees: 'Lattice Aspect doesn’t read the sign-in to run the guide.' };
}

const DOES = 'It talks you through your AI tools, your notes and a first project, and shows each step here for you to confirm. The app installs and sets things up only when you click a step’s card. You choose when to send the first message.';
/** What the band says before the guide starts, in one sentence (the client test reads it). */
export function guideSays(choice: Pick<RuntimeChoice, 'key'> | undefined, view: Pick<GuideView, 'guide' | 'accounts'> | undefined): string {
  if (view?.guide?.nativeTrusted) return OPENCODE_TRUSTED_DISCLOSURE;
  if (view?.guide) return `Your guide runs on ${RUNTIME_SHORT[view.guide.runtime]}: ${REACH_WORDS[view.guide.reach]}. Nothing is written until you confirm it.`;
  if (!choice) return `A guide is an AI tool on this PC that talks you through the setup. None was found yet: install one with its maker’s installer${moduleOn('local-models') ? ' (or set up a local model server)' : ''}, then click Check again. The list here says where each one comes from.`;
  const account = accountOf(view, choice.key), name = RUNTIME_SHORT[choice.key];
  if (account.ready) return `Starts one agent on ${name}, using ${account.says}. ${DOES}`;
  return account.choosable ? `${account.fix} Then the guide starts one agent on ${name}. ${DOES}` : account.fix ?? `${name} cannot guide on this setup yet.`;
}

/** What the guide sees of yours besides what you write to it, said under the composer: what Agentic OS found on this PC,
 * and in Standard Local what that mode can read. */
export function guideSees(access: GuideMode['access']): string {
  return `Only you send. The guide also sees what Lattice Aspect found on this PC: the names and folders of your projects, where your notes are, and which AI tools are signed in.${access === 'standard' ? ' In Standard Local it can also read anything your Windows account can read.' : ''}`;
}

/** The guide view, read when the band mounts, while the conversation or the start form is open (a step may arrive at any
 * moment then), and when an account is chosen for a runtime (the start form shows that choice). */
export function useGuide(open: boolean) {
  const [view, publish] = useState<GuideView>();
  const [error, setError] = useState<string>();
  const generation = useRef(0);
  const setView = useCallback((next: GuideView) => { generation.current++; publish(next); setError(undefined); }, []);
  const epoch = useAccountRouteEpoch();
  const reload = useCallback(async () => {
    const started = ++generation.current;
    try {
      const next = await guideApi.view();
      if (started === generation.current) { publish(next); setError(undefined); }
      return next;
    } catch (e) {
      if (started === generation.current) setError((e as Error).message);
      return undefined;
    }
  }, []);
  useEffect(() => { void reload(); }, [reload, epoch]);
  useEffect(() => {
    if (!open && !view?.guide?.ending) return;
    const t = window.setInterval(() => { void reload(); }, 2500);
    return () => window.clearInterval(t);
  }, [open, reload, view?.guide?.ending]);
  return { view, setView, error, reload };
}

export interface GuideBandProps {
  onLocalSetup?: () => void;
  choices: readonly RuntimeChoice[];
  detection?: RuntimeDetectionReport;
  detectionError?: string;
  checking: boolean;
  checkAgain: () => void;
  starters: readonly Starter[];
  folderRoot: string;
  /** The runtime picked on the first screen's agent card, offered first. */
  picked?: RuntimeKey;
  onTeam: (r: StarterResult) => void;
  onProject: (id: string) => void;
  /** Opens the existing blank Terminal panel. The person types `claude`; this never launches or sends to Claude Code. */
  canOpenNativeTerminal?: boolean;
  onOpenNativeTerminal?: () => void;
}

/** The band on Start here: the guide's way in. Nothing for a setup it is not offered on (the beginner's view off). */
export function GuideBand(props: GuideBandProps) {
  const { choices, detection } = props;
  const [open, setOpen] = useState(false);
  const { view, setView, error, reload } = useGuide(open);
  const chosen = guideChoice(choices, view, props.picked);
  const toast = useApp((s) => s.toast);
  const end = async () => {
    try {
      const ended = await guideApi.end();
      setView(ended);
      toast(ended.guide?.ending ? `Lattice Aspect is waiting for ${RUNTIME_SHORT[ended.guide.runtime]} to stop before it closes this guide.` : 'The setup guide ended. Its conversation is kept with your archived agents.', 'ok');
    } catch (e) { toast((e as Error).message, 'danger'); }
  };
  const setAside = async (sessionId: string) => {
    try {
      const next = await guideApi.setAside(sessionId);
      setView(next); setOpen(true);
      toast('The previous guide was set aside. You can find its conversation and check its programs in Agents.', 'ok');
    } catch (e) { toast((e as Error).message, 'danger'); }
  };
  return (
    <GuideBandView {...props} view={view} error={error} chosen={chosen} onOpen={() => setOpen(true)} onEnd={() => void end()} onSetAside={(sessionId) => void setAside(sessionId)}>
      {open && view ? (view.guide
        ? <GuideConversation view={view} setView={setView} reload={reload} choices={choices} starters={props.starters} folderRoot={props.folderRoot} onClose={() => setOpen(false)} onEnd={() => void end()} onSetAside={(sessionId) => void setAside(sessionId)} onTeam={props.onTeam} onProject={props.onProject} />
        : chosen ? <StartGuide onLocalSetup={props.onLocalSetup} choices={choices} choice={chosen} detection={detection} accounts={view.accounts} canOpenNativeTerminal={props.canOpenNativeTerminal} onOpenNativeTerminal={props.onOpenNativeTerminal} onClose={() => setOpen(false)} onStarted={(v) => setView(v)} /> : null) : null}
    </GuideBandView>
  );
}

/** The tool the band offers first: the one picked on the first screen, or another found, that has an account it can run on
 * now; else one whose account can be chosen in the start form; else the first found (the band then says why it cannot). */
export function guideChoice(choices: readonly RuntimeChoice[], view: Pick<GuideView, 'accounts'> | undefined, picked?: RuntimeKey): RuntimeChoice | undefined {
  const ready = (c: RuntimeChoice) => accountOf(view, c.key).ready, open = (c: RuntimeChoice) => { const a = accountOf(view, c.key); return a.ready || !!a.choosable; };
  const order: Array<(c: RuntimeChoice) => boolean> = [(c) => c.key === picked && ready(c), ready, (c) => c.key === picked && open(c), open, (c) => c.key === picked];
  for (const test of order) { const c = choices.find(test); if (c) return c; }
  return choices[0];
}

/** The band as drawn from what is known: the guide's view, the tool chosen. No state of its own (the client test renders it). */
export function GuideBandView({ onLocalSetup, choices, detection, detectionError, checking, checkAgain, view, error, chosen, onOpen, onEnd, onSetAside, children }: Pick<GuideBandProps, 'onLocalSetup' | 'choices' | 'detection' | 'detectionError' | 'checking' | 'checkAgain'> & { view?: GuideView; error?: string; chosen?: RuntimeChoice; onOpen: () => void; onEnd: () => void; onSetAside: (sessionId: string) => void; children?: React.ReactNode }) {
  if (view && !view.offered) return null;
  const looked = !!detection || !!detectionError;
  const guide = view?.guide;
  // a tool with no account it can run on, and none that can be chosen here, is not offered a Start that would be refused
  const account = chosen ? accountOf(view, chosen.key) : undefined, accountBlocked = !!account && !account.ready && !account.choosable;
  // every runtime that can be the guide, the Local ones while Local models is on, each with what it needs
  const listed = RUNTIME_KEYS.filter((k) => k !== 'local-hermes' && (!k.startsWith('local-') || moduleOn('local-models')));
  return (
    <section className="sh-card hm-glass sh-guide" aria-label="Set up with a guide">
      {view?.lastStartFailure ? <p className="sh-signal small" role="status">Last start on {RUNTIME_SHORT[view.lastStartFailure.runtime]}: {view.lastStartFailure.reason}</p> : null}
      <div className="sh-guide-lead">
        <div className="sh-card-head">
          <span className="sh-tile" aria-hidden><MessagesSquare size={17} /></span>
          <h2>{guide ? 'Your setup guide' : 'Set up with a guide'}</h2>
        </div>
        <p className="sh-says">{!view ? (error ? `The guide couldn’t be read: ${error}` : 'Reading…') : looked || guide ? guideSays(chosen, view) : 'Looking for AI tools on this PC…'}</p>
        {guide?.cannotRun ? <p className="sh-note sh-signal">{guide.cannotRun}</p> : null}
        {guide?.ending ? <p className="sh-note sh-signal" role="status">Ending is still in progress. Choose Start a new guide to set this one aside. Its programs keep running, and you can still see them and its conversation in Agents. Nothing is sent.</p> : null}
        {guide?.endProblem ? <p className="sh-note sh-signal" role="alert">{guide.endProblem}</p> : null}
      </div>
      {guide ? (
        <div className="sh-guide-who">
          <AgentOrb slot={runtimeSlot(guide.runtime)} tone="idle" size={30} />
          <span><b>{RUNTIME_SHORT[guide.runtime]}</b><span className="faint">started {new Date(guide.startedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</span></span>
        </div>
      ) : looked && !choices.length ? (
        <ul className="sh-guide-install" role="list" aria-label="What to install">
          {listed.map((k) => <li key={k} title={GUIDE_RUNTIMES[k].install}><b>{RUNTIME_SHORT[k]}</b><span>{GUIDE_RUNTIMES[k].get.from}{GUIDE_RUNTIMES[k].get.then ? <>, then <code>{GUIDE_RUNTIMES[k].get.then}</code></> : null}</span></li>)}
        </ul>
      ) : chosen ? (
        <div className="sh-guide-who">
          <AgentOrb slot={runtimeSlot(chosen.key)} tone="idle" size={30} />
          <span><b>{chosen.localModel ? chosen.label : RUNTIME_SHORT[chosen.key]}</b><span className="faint">{chosen.label} · {SIGNED[chosen.signedIn]}{choices.length > 1 ? ` · or one of ${choices.length - 1} other${choices.length > 2 ? 's' : ''} in the next step` : ''}</span></span>
        </div>
      ) : null}
      <div className="sh-acts sh-guide-acts">
        {guide ? (
          <>
            <button className="hm-go" onClick={onOpen}>Continue the conversation <ArrowRight size={14} aria-hidden /></button>
            {guide.ending || guide.endProblem ? <button className="hm-ghost" onClick={() => onSetAside(guide.sessionId)}>Start a new guide</button> : <button className="hm-ghost" onClick={onEnd}>End the guide</button>}
          </>
        ) : chosen ? (
          <button className="hm-go" disabled={!view || (accountBlocked && chosen?.key !== 'claude')} title={accountBlocked ? account?.fix : undefined} onClick={onOpen}>Start the guide on {chosen.localModel ? chosen.label : RUNTIME_SHORT[chosen.key]}… <ArrowRight size={14} aria-hidden /></button>
        ) : looked ? (
          <button className="hm-ghost" onClick={checkAgain} disabled={checking}><RefreshCw size={13} className={checking ? 'spin' : undefined} aria-hidden /> {checking ? 'Checking…' : 'Check again'}</button>
        ) : null}
        {onLocalSetup ? <button type="button" className="hm-ghost" onClick={onLocalSetup}>Set up your own local model</button> : null}
      </div>
      {children}
    </section>
  );
}

/** The modes the start form offers for a runtime on this PC: those it can run, and whether the newcomer chooses between them
 * (only where one reaches the app's tools and another does not; none since 2026-11-20, when Gemini in Project Restricted
 * took them too, so its guide starts in that narrower mode). */
export function guideModes(runtime: RuntimeKey, unavailable: readonly GuideMode['access'][]): { modes: GuideMode[]; choosable: boolean } {
  const modes = GUIDE_RUNTIMES[runtime].modes.filter((m) => !unavailable.includes(m.access));
  return { modes, choosable: modes.length > 1 && new Set(modes.map((m) => m.reach === 'buttons')).size > 1 };
}

/** The footer must distinguish a failed access read from an access read still in progress, so the person can recover. */
export function guideAccessProblem(runtime: RuntimeKey, modes: ReturnType<typeof useAccessModes>['modes'], error: string): string | undefined {
  if (error) return `${error} Retry the access check.`;
  const unavailable = (modes ?? []).filter((m) => !m.available).map((m) => m.mode);
  const usable = guideModes(runtime, unavailable).modes;
  return !modes ? 'Checking which access modes work on this PC…' : !usable.length ? `${RUNTIME_SHORT[runtime]} cannot run in either guide mode on this PC. ${unavailable.map((m) => modes.find((x) => x.mode === m)?.reason).filter(Boolean).at(0) ?? 'Choose another tool.'}` : undefined;
}

/** The start form: the tool, the mode where it has a choice, the model from its own list, the scope, the trust tick. */
export function StartGuide({ onLocalSetup, choices, choice: first, detection, accounts, canOpenNativeTerminal, onOpenNativeTerminal, onClose, onStarted }: { checkAgain?: () => void; onLocalSetup?: () => void; choices: readonly RuntimeChoice[]; choice: RuntimeChoice; detection?: RuntimeDetectionReport; accounts?: GuideView['accounts']; canOpenNativeTerminal?: boolean; onOpenNativeTerminal?: () => void; onClose: () => void; onStarted: (v: GuideView) => void }) {
  const [runtime, setRuntime] = useState<RuntimeKey>(first.key);
  const choice = choices.find((c) => c.key === runtime) ?? first;
  const { backend } = backendOf(choice.key), account = accountOf({ accounts }, choice.key);
  const { modes, error: accessError, reload: reloadAccess } = useAccessModes(backend, choice.key);
  const reportRead = useCallback((stage: 'access' | 'models') => {
    if (choice.key === 'opencode') void guideApi.noteReadFailure({ runtime: choice.key, stage }).catch(() => undefined);
  }, [choice.key]);
  useEffect(() => { if (accessError) reportRead('access'); }, [accessError, reportRead]);
  const unavailable = useMemo(() => (modes ?? []).filter((m) => !m.available).map((m) => m.mode), [modes]);
  const { modes: usable, choosable } = guideModes(choice.key, unavailable);
  const [access, setAccess] = useState<GuideMode['access']>();
  const mode = guideMode(choice.key, { ...(access ? { access } : {}), unavailable });
  const [model, setModel] = useState<Row>({ runtime: choice.key, model: choice.localModel ? 'strata:' + choice.localModel : '', endpoint: choice.localEndpoint, effort: '' });
  const [nativeChoice, setNativeChoice] = useState(false);
  const nativeTrusted = choice.key === 'opencode' && nativeChoice;
  const chooseOpenCodeRoute = (native: boolean) => {
    setNativeChoice(native); setTrust(false); setError(undefined);
    setModel({ runtime: 'opencode', model: '', effort: '' }); key.current = newKey();
  };
  const [trust, setTrust] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const key = useRef(newKey());
  // another tool: its own mode, model and trust tick, and a new key
  const pick = (k: RuntimeKey) => { if (k === runtime) return; setNativeChoice(false); setRuntime(k); setAccess(undefined); const next = choices.find(c => c.key === k); setModel({ runtime: k, model: next?.localModel ? 'strata:' + next.localModel : '', endpoint: next?.localEndpoint, effort: '' }); setTrust(false); setError(undefined); key.current = newKey(); };
  const config = guideConfig(choice.key, mode, { nativeTrusted, model: model.model || 'model', ...(model.effort ? { effort: model.effort } : {}), ...(model.endpoint ? { endpoint: model.endpoint } : {}) });
  const summary = describeAccess({ provider: backend, config, cwd: 'its own empty folder' });
  const method = detection?.runtimes.find((r) => r.key === choice.key)?.method;
  const blocked = account.choosable ? `Choose the account ${RUNTIME_SHORT[choice.key]} runs on first.`
    : choice.key === 'claude' && account.fix ? account.fix : `${RUNTIME_SHORT[choice.key]} cannot run here yet: choose another tool.`;
  const accessMissing = guideAccessProblem(choice.key, modes, accessError);
  const missing = !account.ready ? blocked : accessMissing ?? (nativeTrusted && !nativeOpenCodeModel(model.model) ? 'Choose your OpenCode provider/model.' : !model.model ? 'Choose a model.' : !trust ? 'Tick the trust line first.' : undefined);
  const start = async () => {
    if (missing || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      onStarted(await guideApi.start({ key: key.current, runtime: choice.key, access: mode.access, ...(nativeTrusted ? { nativeTrusted: true as const } : {}), model: model.model, ...(model.effort ? { effort: model.effort } : {}), ...(model.endpoint ? { endpoint: model.endpoint } : {}), trust: true }));
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && /Nothing was (made|started)\.$/.test(e.message)) key.current = newKey();
      // The form's selection is stale. Read the service's existing availability without another Codex self-test; the
      // scope may fall back to Standard Local, so require a new acknowledgement before another Start.
      if (e instanceof ApiError && /cannot run in (Project Restricted|Standard Local) on this PC/.test(e.message)) { setTrust(false); reloadAccess(); }
      setBusy(false);
    }
  };
  return (
    <Modal title="Start the setup guide" onClose={() => { if (!busy) onClose(); }} footer={<><span className="faint small sh-why" role="status">{missing ?? ''}</span><span className="grow" /><button className="btn ghost" disabled={busy} onClick={onClose}>Cancel</button><button className="btn primary" data-autofocus disabled={!!missing || busy} onClick={() => void start()}>{busy ? 'Starting…' : 'Start the guide'}</button></>}>
      <div className="sh-starter sh-guide-start">
        {choices.length > 1 ? (
          <div className="sh-choices sh-guide-choices" role="radiogroup" aria-label="Which tool guides you" style={{ gridTemplateColumns: `repeat(${chipColumns(choices.length)}, minmax(0, 1fr))` }}>
            {choices.map((c) => (
              <button key={c.key} type="button" role="radio" aria-checked={c.key === choice.key} className={`sh-choice${c.key === choice.key ? ' on' : ''}`} disabled={busy} onClick={() => pick(c.key)} title={`${c.label} · ${SIGNED[c.signedIn]}`}>
                <AgentOrb slot={runtimeSlot(c.key)} tone="idle" size={20} />
                <span>{c.localModel ? c.label : RUNTIME_SHORT[c.key]}</span>
                {c.signedIn === 'no' ? <i className="sh-choice-signal" aria-label="not signed in" /> : null}
              </button>
            ))}
          </div>
        ) : null}
        {onLocalSetup ? <button type="button" className="btn ghost sm" disabled={busy} onClick={() => { onClose(); onLocalSetup(); }}>Set up your own local model</button> : null}
        <div className="sh-agent">
          <AgentOrb slot={runtimeSlot(choice.key)} tone="idle" size={34} />
          <div className="sh-agent-body">
            <div className="sh-agent-head"><b>Setup guide</b><span className="faint small">on {choice.label} · {SIGNED[choice.signedIn]}</span></div>
            {account.ready
              ? <span className="sh-agent-does">Runs on {account.says}{account.ownSignIn && method ? ` (${method})` : ''}. {account.sees}</span>
              : <span className="sh-agent-does sh-signal">{account.fix}</span>}
            {choosable ? (
              <div className="seg perm-seg" role="radiogroup" aria-label="How the guide takes its steps">
                {usable.map((m) => <button key={m.access} type="button" role="radio" aria-checked={m.access === mode.access} aria-pressed={m.access === mode.access} onClick={() => setAccess(m.access)}>{m.reach === 'buttons' ? 'Its folder only · steps as buttons' : 'Steps as cards · reads outside its folder'}</button>)}
              </div>
            ) : null}
            {choice.key === 'opencode' ? <fieldset disabled={busy}><legend>OpenCode provider access</legend>
              <label><input type="radio" name="guide-opencode-route" checked={!nativeTrusted} onChange={() => chooseOpenCodeRoute(false)} /> Controlled · configured local model</label>
              <label><input type="radio" name="guide-opencode-route" checked={nativeTrusted} onChange={() => chooseOpenCodeRoute(true)} /> Trusted · my signed-in OpenCode provider</label>
              <p>{OPENCODE_TRUSTED_DISCLOSURE}</p>
            </fieldset> : null}
            {nativeTrusted ? null : <p className="small sh-agent-web">{mode.says}</p>}
            {/* the account first, with the app's own choice where one can be made (choosing it starts nothing); the model once it can run */}
            <div className="sh-agent-model">{account.ready
              ? nativeTrusted ? <NativeOpenCodeModels model={model.model} onModel={id => { setTrust(false); setModel({ runtime: choice.key, model: id, effort: '' }); }} /> : <AgentModel key={choice.key} onReadFailure={() => reportRead('models')} runtime={choice.key} backend={backend} row={model} onChange={(p) => setModel((r) => ({ ...r, ...p }))} />
              : <AccountRouteCard key={choice.key} provider={backend} blocked={`The guide starts on ${RUNTIME_SHORT[choice.key]} once it has an account it can run on.`} showCurrent nativeClaude={choice.key === 'claude' ? { canOpenTerminal: canOpenNativeTerminal, onOpenTerminal: onOpenNativeTerminal } : undefined} />}</div>
            {nativeTrusted ? null : <span className="sh-agent-access"><PermissionsChips summary={summary} /><span className={`perm-tag r-${summary.reads}`}>{summary.reads === 'folder' ? 'reads its folder' : 'reads beyond its folder'}</span></span>}
            {choice.key !== 'opencode' && choice.signedIn === 'no' && (choice.key !== 'claude' || account.ready) ? <p className="sh-signal small">{RUNTIME_SHORT[choice.key]} says it is not signed in{choice.signInCommand ? <>: run <code>{choice.signInCommand}</code> in a terminal before your first message</> : ''}.</p> : null}
          </div>
        </div>
        <label className="managed-check sh-trust"><input type="checkbox" checked={trust} disabled={busy} onChange={(e) => setTrust(e.target.checked)} /> {nativeTrusted ? 'I allow these native OpenCode tools and plugins to act as my Windows account without a Lattice approval card.' : <>I trust {RUNTIME_SHORT[choice.key]} with the access shown. It works in a new empty folder and only reviews. It writes nothing.</>}</label>
        <p className="sh-says" role="status">Makes one agent, “Setup guide”, on {RUNTIME_SHORT[choice.key]}, in a new empty folder with no project. It doesn’t start yet. Lattice Aspect writes its first message from what it found on this PC, and the guide only answers once you write to it. It doesn’t message or start other agents, or give anyone new access.</p>
        {accessError ? <><p className="err" role="alert">{accessError}</p><button className="btn ghost sm" type="button" disabled={busy} onClick={reloadAccess}>Retry access check</button></> : null}
        {error ? <p className="err" role="alert">{error}</p> : null}
      </div>
    </Modal>
  );
}

/**
 * The conversation in time order, with each step card after the guide's reply of the turn that proposed it: a runtime
 * often calls its tool before it says why, and the reply speaks of the card as below it. A card moves past the guide's
 * messages that follow it, never past the person's next message or another card.
 */
export function timeline(rows: readonly ManagedEvent[], steps: readonly GuideStep[]): Array<{ at: string; msg?: ManagedEvent; step?: GuideStep }> {
  const items: Array<{ at: string; msg?: ManagedEvent; step?: GuideStep }> = [...rows.map((e) => ({ at: e.at ?? e.observedAt, msg: e })), ...steps.map((s) => ({ at: s.at, step: s }))].sort((a, b) => a.at.localeCompare(b.at));
  for (let i = items.length - 2; i >= 0; i--) {
    if (!items[i]!.step) continue;
    let j = i;
    while (j + 1 < items.length && items[j + 1]!.msg && items[j + 1]!.msg!.kind !== 'user') { [items[j], items[j + 1]] = [items[j + 1]!, items[j]!]; j++; }
  }
  return items;
}

type Opened = { kind: 'vault' } | { kind: 'starters' } | { kind: 'starter'; starter: TeamShape & { id?: string }; step?: GuideStep; shared?: SharedTeam };

/** The conversation: the greeting, the messages, the step cards and requests in time order, the buttons, the composer. */
export function GuideConversation({ externalError, onSetupOpened, view, setView, reload, choices, starters, folderRoot, onClose, onEnd, onSetAside, onTeam, onProject }: { externalError?: string; onSetupOpened?: () => void; view: GuideView; setView: (v: GuideView) => void; reload: () => Promise<GuideView | undefined>; choices: readonly RuntimeChoice[]; starters: readonly Starter[]; folderRoot: string; onClose: () => void; onEnd: () => void; onSetAside: (sessionId: string) => void; onTeam: (r: StarterResult) => void; onProject: (id: string) => void }) {
  const g = view.guide!;
  const { data, error } = useManaged(g.sessionId, true);
  const [busy, setBusy] = useState(false), [issue, setIssue] = useState('');
  const draft = useManagedDraft(g.sessionId, true, busy), { text, version } = draft;
  const attempt = useRef<Parameters<typeof managedApi.send>[1] | undefined>(undefined);
  const typed = useRef<{ session: string; text: string; revision: string | null } | undefined>(undefined);
  const [composerResult, setComposerResult] = useState('');
  const [opened, setOpened] = useState<Opened>();
  const toast = useApp((s) => s.toast);
  const tail = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => managedRows(data?.events ?? [], false).filter((e): e is MessageRow => !('steps' in e) && e.kind !== 'gap'), [data?.events]);
  const items = useMemo(() => timeline(rows, view.steps), [rows, view.steps]);
  useEffect(() => { tail.current?.scrollIntoView({ block: 'end' }); }, [items.length]);
  const active = !!data && ACTIVE_EXECUTION.includes(data.session.execution);
  const [, refreshClock] = useState(0);
  const latestSend = useMemo(() => [...(data?.actions ?? [])].reverse().find(a => a.kind === 'send'), [data?.actions]);
  const deadline = latestSend ? Date.parse(latestSend.createdAt) + GUIDE_REPLY_WAIT_MS : undefined;
  useEffect(() => {
    if (!deadline || deadline <= Date.now()) return;
    const timer = window.setTimeout(() => refreshClock(n => n + 1), deadline - Date.now() + 1);
    return () => window.clearTimeout(timer);
  }, [deadline]);
  const replyStatus = data ? guideReplyStatus(g.runtime, data.session, data.actions, data.custody, Date.now(), data.events) : undefined;
  const requests = data?.requests.filter((r) => r.state === 'pending') ?? [];
  const sendable = !!data && !g.ending && !g.cannotRun && !data.session.archivedAt && data.session.execution !== 'unknown' && !data.availability;
  const send = async () => {
    if (!text.trim() || busy || !version || !sendable) return;
    setBusy(true); setIssue('');
    try {
      if (!attempt.current) { const d = await draft.save(); attempt.current = { text: d.text.trim(), draftVersion: d.version, idempotencyKey: crypto.randomUUID() }; }
      if (isGuideYes(attempt.current.text)) {
        const approved = await guideApi.composerYes({ sessionId: g.sessionId, text: attempt.current.text, key: attempt.current.idempotencyKey,
          draftVersion: attempt.current.draftVersion, shown: typed.current?.session === g.sessionId && typed.current.text.trim() === attempt.current.text ? typed.current.revision : null });
        draft.adopt(await managedApi.draft(g.sessionId));
        setView(approved.view); setComposerResult(approved.message);
        if (!approved.view.guide) toast(approved.message, 'info');
        attempt.current = undefined; typed.current = undefined;
        return;
      }
      const result = await managedApi.send(g.sessionId, attempt.current);
      draft.adopt(result.draft);
      if (['failed', 'cancelled'].includes(result.delivery)) { attempt.current = undefined; throw new Error(result.error ?? 'The message was not sent. Look at it and send it again.'); }
      attempt.current = undefined;
      sessionQuery(g.sessionId).refresh();
    } catch (e) {
      if (['STALE', 'CAPACITY', 'BAD_REQUEST', 'FORBIDDEN', 'BUSY'].includes((e as ApiErrorType).code ?? '')) attempt.current = undefined;
      setIssue((e as Error).message);
    } finally { setBusy(false); }
  };
  const act = async (work: () => Promise<GuideView>, ok?: string) => {
    setBusy(true); setIssue('');
    try { const v = await work(); setView(v); if (ok) toast(ok, 'ok'); } catch (e) { setIssue((e as Error).message); } finally { setBusy(false); }
  };
  const confirm = async (step: GuideStep) => {
    if (step.kind === 'starter-project') {
      const starter = starters.find((s) => s.id === step.starter);
      if (starter) setOpened({ kind: 'starter', starter, step });
      return;
    }
    if (step.kind === 'import-file' && step.share?.kind === 'team') {
      try {
        const check = await guideApi.share(step.id);
        if (check.file.kind === 'team') setOpened({ kind: 'starter', starter: check.file.team, step, shared: { file: check.file, label: check.name } });
      } catch (e) { setIssue((e as Error).message); }
      return;
    }
    await act(() => guideApi.confirm(step.id));
  };
  // a sub-form (the notes settings, a starter's dialog) takes the place of the conversation while it is open
  if (opened?.kind === 'vault') return <VaultSettings onClose={() => { setOpened(undefined); void reload(); }} />;
  if (opened?.kind === 'starter') {
    const { starter, step, shared } = opened;
    return <StarterDialog starter={starter} folderRoot={folderRoot} choices={choices} shared={shared} {...(step ? { initial: { ...(step.projectName ? { name: step.projectName } : {}), ...(step.folder ? { folder: step.folder } : {}) }, create: async (input: TeamFormInput) => { const v = await guideApi.confirm(step.id, input); setView(v); return madeResult(v, step.id, input); } } : {})} onClose={() => setOpened(undefined)} onMade={(r) => { setOpened(undefined); void reload(); toast(r.message, 'ok'); }} />;
  }
  const buttons = g.reach === 'buttons';
  return (
    <Modal title="Setup guide" onClose={onClose} footer={<>{g.ending || g.endProblem ? <button className="btn ghost" disabled={busy} onClick={() => onSetAside(g.sessionId)}>Start a new guide</button> : <button className="btn ghost" disabled={busy} onClick={onEnd}>End the guide</button>}<span className="grow" /><button className="btn" onClick={onClose}>Close</button></>}>
      <div className="sh-starter sh-guide-chat">
        <div className="sh-guide-chat-head">
          <AgentOrb slot={runtimeSlot(g.runtime)} tone={active ? 'busy' : 'idle'} size={30} />
          <span><b>Setup guide</b> <span className="faint">on {RUNTIME_SHORT[g.runtime]} · {g.access === 'restricted' ? 'Project Restricted' : 'Standard Local'} · reviews only</span></span>
          <span className="grow" />
          <span className={`sh-guide-reach${buttons ? ' buttons' : ''}`}>{buttons ? 'Talks you through it. The steps are the buttons below.' : 'Suggests steps as cards. You confirm each one.'}</span>
        </div>
        {g.cannotRun ? <p className="sh-note sh-signal">{g.cannotRun}</p> : null}
        {g.ending ? <p className="sh-note sh-signal" role="status">Lattice Aspect is waiting for {RUNTIME_SHORT[g.runtime]} to stop before closing the guide.</p> : null}
        {g.ending ? <p className="sh-note sh-signal">Choose Start a new guide to set this one aside. Its programs keep running, and you can still see them and its conversation in Agents. Nothing is sent.</p> : null}
        {g.endProblem ? <p className="sh-note sh-signal" role="alert">{g.endProblem}</p> : null}
        {g.ending || data?.session.execution === 'unknown' ? <button type="button" className="btn sm" onClick={() => { if (dock.open('conversation', { sessionKey: `${backendOf(g.runtime).backend}:${g.sessionId}` })) onClose(); }}>Open recovery controls</button> : null}
        {error ? <p className="sh-note sh-signal">The conversation could not be read: {error}</p> : null}
        {replyStatus ? <p className="sh-note sh-signal" role="alert">{replyStatus}</p> : null}
        <div className="sh-guide-transcript" role="log" aria-label="The conversation with your setup guide">
          <article className="sh-guide-msg guide">
            <div className="sh-guide-meta">From Lattice Aspect · what it found on this PC <time>{new Date(g.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time></div>
            <div className="sh-guide-text">{g.greeting}</div>
          </article>
          {items.map((it) => it.step ? <StepCard onSetupOpened={onSetupOpened ?? onClose} key={`s:${it.step.id}`} step={it.step} busy={busy} onConfirm={() => void confirm(it.step!)} onDismiss={() => void act(() => guideApi.dismiss(it.step!.id), 'Set aside. Nothing was written.')} onUndo={async () => { if (await useApp.getState().confirm(`Take back “${GUIDE_STEP_TITLE[it.step!.kind]}”?`, 'Anything this step made is removed if it’s unchanged and unused. Anything else stays, and you’ll see its name.')) await act(() => guideApi.undo(it.step!.id)); }} onTeam={(r) => onTeam(r)} onProject={onProject} />
            : it.msg ? <article key={it.msg.id} className={`sh-guide-msg ${it.msg.kind === 'user' ? 'you' : 'guide'}`}><div className="sh-guide-meta">{it.msg.kind === 'user' ? 'You' : RUNTIME_SHORT[g.runtime]} <time>{new Date(it.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time></div><div className="sh-guide-text">{it.msg.kind === 'user' ? it.msg.text : <ReplyMarkdown text={it.msg.text} />}</div></article> : null)}
          {active && !replyStatus && !g.ending ? <p className="faint small sh-guide-busy"><span className="ag-spinner sm" /> Waiting for {RUNTIME_SHORT[g.runtime]} to answer…</p> : null}
          {requests.map((r) => <RequestCard key={r.id} request={r} refresh={() => sessionQuery(g.sessionId).refresh()} />)}
          <div ref={tail} />
        </div>
        <details className="sh-guide-buttons"><summary>Set up tools and features</summary>
          <div className="sh-guide-button-row">{GUIDE_SETUP_TARGETS.map(target => {
            const choice = guideSetupChoice(target);
            if (choice.panel && !moduleOn(choice.panel)) return null;
            return <button key={target} className="btn sm" disabled={busy || !!g.ending} onClick={() => void act(() => guideApi.reviewSetup(g.sessionId, target))}>{choice.label}</button>;
          })}</div>
        </details>
        <GuideButtons prominent={buttons} starters={starters} openStarters={opened?.kind === 'starters'} onVault={() => setOpened({ kind: 'vault' })} onStarters={() => setOpened(opened?.kind === 'starters' ? undefined : { kind: 'starters' })} onStarter={(s) => setOpened({ kind: 'starter', starter: s })} onImport={() => { onClose(); openImport(); }} />
        <div className="ag-composer ag-simple sh-guide-composer">
          <textarea aria-label="Message your setup guide" placeholder={sendable ? (active ? 'Message for its next turn…' : 'Write to your guide…') : 'The guide cannot take a message now.'} value={text} disabled={busy || !sendable} maxLength={20000} onChange={(e) => {
            const value = e.target.value, inputType = (e.nativeEvent as InputEvent).inputType;
            if (!text.trim() && !draft.handoffDispatchId && inputType === 'insertText')
              typed.current = { session: g.sessionId, text: value, revision: view.steps.find(s => s.yesRevision)?.yesRevision ?? null };
            else if (value.trim() && typed.current?.text === text && (inputType === 'insertText' || inputType?.startsWith('delete')))
              typed.current.text = value;
            else typed.current = undefined;
            setComposerResult(''); attempt.current = undefined; draft.edit(value);
          }} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
          {composerResult ? <p role="status">{composerResult}</p> : null}
          {draft.error ? <div className="err" role="alert">{draft.error}</div> : null}
          {issue || externalError ? <div className="err" role="alert">{issue || externalError}</div> : null}
          <div className="ag-composer-bar"><span className="faint small">{g.nativeTrusted ? OPENCODE_TRUSTED_DISCLOSURE : guideSees(g.access)}</span><span className="grow" /><button className="btn primary sm" aria-label={'Send to ' + RUNTIME_SHORT[g.runtime]} disabled={busy || !text.trim() || !version || !sendable} onClick={() => void send()}><ArrowUp size={14} /> Send to {RUNTIME_SHORT[g.runtime]}</button></div>
        </div>
      </div>
    </Modal>
  );
}

/** One step the guide proposed: what it writes and where, then Confirm or Not now; once made, what it did and Undo. */
export function StepCard({ step, busy, onSetupOpened, onConfirm, onDismiss, onUndo, onTeam, onProject }: { step: GuideStep; busy: boolean; onSetupOpened?: () => void; onConfirm: () => void; onDismiss: () => void; onUndo: () => void; onTeam: (r: StarterResult) => void; onProject: (id: string) => void }) {
  const Icon = STEP_ICON[step.kind];
  const setup = step.kind === 'review-setup' && step.target ? guideSetupChoice(step.target) : undefined;
  const confirmLabel = setup ? 'Approve setup review' : step.kind === 'starter-project' ? 'Open the starter’s form' : step.kind === 'import-file' && step.share?.kind === 'team' ? 'Open the team’s form' : step.kind === 'import-file' ? 'Approve import' : 'Approve notes folder';
  return (
    <section className={`sh-guide-step st-${step.state}`} aria-label={`Step: ${GUIDE_STEP_TITLE[step.kind]}`}>
      <div className="sh-guide-step-head">
        <span className="sh-row-icon"><Icon size={15} aria-hidden /></span>
        <b>{setup?.label ?? GUIDE_STEP_TITLE[step.kind]}</b>
        <span className={`sh-guide-state st-${step.state}`}>{step.state === 'proposed' ? 'waiting for you' : step.state === 'done' ? 'done' : step.state === 'undone' ? 'taken back' : 'set aside'}</span>
      </div>
      {step.why ? <p className="sh-guide-why"><span className="faint">Your guide: </span>{step.why}</p> : null}
      {step.state === 'proposed' ? (
        <>
          <span className="sh-says-label">{setup ? 'What you are approving' : 'What it writes, and where'}</span>
          <ul className="sh-guide-writes">{step.writes.map((w, i) => <li key={i}>{w}</li>)}</ul>
          {step.yesRevision ? <p className="faint small">You can also type yes to approve {step.kind === 'starter-project' ? 'this project without a team' : 'this notes folder'}.</p> : null}
          {step.share ? <details className="sh-guide-shown"><summary>Every text in {step.share.name}</summary><ShownTexts shown={step.share.shown} /></details> : null}
          <div className="sh-guide-step-acts">
            <button className="btn primary sm" disabled={busy} onClick={onConfirm}>{step.kind === 'starter-project' || (step.kind === 'import-file' && step.share?.kind === 'team') ? null : <Check size={13} aria-hidden />} {confirmLabel}</button>
            <button className="btn ghost sm" disabled={busy} onClick={onDismiss}>Decline</button>
          </div>
        </>
      ) : (
        <>
          {step.state === 'done' && setup && step.target ? <GuideSetupDestination onOpened={onSetupOpened} target={step.target} /> : null}
          {step.result ? <p className="sh-guide-result">{step.result}</p> : null}
          {step.state === 'done' ? (
            <div className="sh-guide-step-acts">
              {step.made?.team ? <button className="btn sm" onClick={() => onTeam({ project: { id: step.made!.projectId ?? '', name: step.made!.team!.name, rootPath: '', made: true }, folder: { path: '', made: false, readme: 'none' }, team: { ...step.made!.team!, members: [], draft: false }, message: '' })}>Open the team <ArrowRight size={13} aria-hidden /></button> : step.made?.projectId ? <button className="btn sm" onClick={() => onProject(step.made!.projectId!)}>Open the project <ArrowRight size={13} aria-hidden /></button> : null}
              {step.undo?.possible ? <button className="btn ghost sm" disabled={busy} onClick={onUndo}><Undo2 size={13} aria-hidden /> Undo</button> : step.undo?.why ? <span className="faint small">{step.undo.why}</span> : null}
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

function GuideSetupDestination({ target, onOpened }: { target: GuideSetupTarget; onOpened?: () => void }) {
  const [error, setError] = useState('');
  const choice = guideSetupChoice(target);
  if (target === 'git') return <GitSetup />;
  if (choice.page) return <a href={choice.page} target="_blank" rel="noreferrer">Open the maker’s install page</a>;
  const panel = choice.panel;
  async function open() {
    try {
      if (!panel || !moduleOn(panel) || !(await intoWorkspace())) throw new Error();
      const params: Record<string, string> = panel === 'local-models' ? { localTab: 'setup' } : panel === 'local-media' ? { mediaMode: 'studio' } : { setup: '1' };
      if (!dock.open(panel, params)) throw new Error();
      onOpened?.();
    } catch { setError('The setup screen could not open. Check the module in Settings and try again.'); }
  }
  return <><button type="button" className="btn sm" onClick={() => void open()}>{choice.label}</button>
    {error ? <span role="alert">{error}</span> : null}</>;
}

/** The steps as buttons under the conversation: the steps themselves for a guide that cannot reach the tools, a step you
 * take yourself for every other. Each
 * opens the page's own form for it, which says what it writes before anything happens. */
function GuideButtons({ prominent, starters, openStarters, onVault, onStarters, onStarter, onImport }: { prominent: boolean; starters: readonly Starter[]; openStarters: boolean; onVault: () => void; onStarters: () => void; onStarter: (s: Starter) => void; onImport: () => void }) {
  return (
    <div className={`sh-guide-buttons${prominent ? ' prominent' : ''}`} role="group" aria-label="Setup steps">
      <span className="sh-says-label">{prominent ? 'The steps' : 'Or take a step yourself'}</span>
      <div className="sh-guide-button-row">
        <button className="btn sm" onClick={onVault}><FolderOpen size={13} aria-hidden /> {GUIDE_BUTTONS['vault-existing']}</button>
        <button className="btn sm" onClick={onVault}><BookOpen size={13} aria-hidden /> {GUIDE_BUTTONS['vault-starter']}</button>
        <button className="btn sm" aria-expanded={openStarters} onClick={onStarters}><Rocket size={13} aria-hidden /> {GUIDE_BUTTONS['starter-project']}</button>
        <button className="btn sm" onClick={onImport}><Upload size={13} aria-hidden /> {GUIDE_BUTTONS['import-file']}</button>
      </div>
      {openStarters ? <div className="sh-guide-button-row">{starters.map((s) => <button key={s.id} className="btn ghost sm" title={s.what} onClick={() => onStarter(s)}>{s.name}</button>)}</div> : null}
    </div>
  );
}


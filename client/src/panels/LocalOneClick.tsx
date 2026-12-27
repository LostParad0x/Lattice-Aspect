import { BrowsePath } from '../setup/BrowsePath';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Cpu } from 'lucide-react';
import { wsApi } from '../workspaces/api';
import { ONECLICK_STEP_WORDS, folderNameProblem, oneClickActive, sizeText, type OneClickChoice, type OneClickPick, type OneClickPlan, type OneClickReport, type OneClickRunView, type OneClickWindow, type PlannedStep } from '@shared/local-oneclick';
import { TIGHT_WORDS } from '@shared/local-hardware';
import { SHORT_WINDOW_WORDS, windowHow } from '@shared/local-setup';
import { profileStateWords } from '@shared/local-here';
import { ADD_TO_TEAM_NOTE, type LocalTeammate } from '@shared/local-team';
import type { EvidenceView } from '@shared/local-assessment-view';
import { EvidenceDrawer, EvidenceSheets } from './LocalAssessment';
import { AddToTeam, useLocalTeam } from './LocalTeam';
import { localServersChanged, useLocalServersChanged } from '../agents/LocalServer';

/**
 * The one-click setup's card (2026-11-22; shared/local-oneclick.ts makes the plan, server/local/oneclick.ts runs it,
 * docs/LOCAL-MODELS.md §23). The first thing in Local models while the module is on: in plain words, what one press will
 * do on this PC (the model it picked, its speed here and where that figure comes from, the download, the free space it
 * needs and has, the folder, and every step with its size), and one button, Set it up. Choose another model opens the same
 * suggestions list the Models tab shows; Change the folder takes another folder. While it runs the card follows the steps
 * (bytes for the downloads) with Cancel; a step that fails says so in one sentence with Try again, which continues from that
 * step. Once a model is set up the card is its short status: running, with Add it to my team (2026-11-23, LocalTeam.tsx:
 * one press makes a Local · Strata agent on it and opens its conversation, sending nothing; Talk to <it> once one is on the
 * team) and Stop, with New agent one quiet link away (Choose its settings first), or not running, with its own Start;
 * whichever way the model was picked, and after a reload (2026-11-22). Setting up another model is asked from that status
 * card (Set up another model). A Start or Stop anywhere reaches it (localServersChanged), and it reads again every 10 s
 * while it shows a server (2026-11-23: a Stop on the Servers tab left it saying running).
 *
 * The window (2026-11-22; the owner that day: "Most users are not going to want a local LLM at 32k context"): the card
 * offers how much the model can keep in mind at once as a choice from the ladder, each with what it needs on the card and
 * whether it fits, measured or estimated; the longest that fits is chosen for the owner.
 *
 * Nothing here starts by itself: the plan is a GET that reads state, and every action is a press.
 */

type Busy = 'start' | 'retry' | 'cancel' | 'server' | 'stop' | undefined;
/** The card's list always picks (Use this one), never downloads, even with no handler given. */
const NOOP = () => undefined;

/** The plan and the run, read when shown and again whenever `again` changes (a new hardware reading, a new detection, a tab
 * shown), and followed every second while a run is under way or a server is starting. */
export function useOneClick(visible: boolean, choice: OneClickChoice, again?: unknown) {
  const [report, setReport] = useState<OneClickReport>();
  const [error, setError] = useState<string>();
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);
  const { model, folder, window, another, card } = choice;
  const load = useCallback(() => wsApi.localOneClick({ ...(model ? { model } : {}), ...(folder ? { folder } : {}), ...(window ? { window } : {}), ...(another ? { another } : {}), ...(card ? { card } : {}) }).then((r) => { if (live.current) { setReport(r); setError(undefined); } }).catch((e) => { if (live.current) setError((e as Error).message); }), [model, folder, window, another, card]);
  useEffect(() => {
    if (visible) void load();
  }, [visible, load, again]);
  const moving = oneClickActive(report?.run) || report?.plan.server?.state === 'starting' || report?.plan.server?.state === 'stopping';
  // a server set up is the card's status (2026-11-23): read again every 10 s while it shows, so a Stop or Start from the
  // Servers tab, the rail or an agent's conversation reaches it, and at once when one of those says so
  const status = report?.plan.state === 'server';
  useEffect(() => {
    if (!visible || (!moving && !status)) return;
    const t = setInterval(() => void load(), moving ? 1000 : 10_000);
    return () => clearInterval(t);
  }, [visible, moving, status, load]);
  useLocalServersChanged(() => { if (visible) void load(); });
  return { report, error, load };
}

/** The card with its state: the owner's choice of model and folder, the list and the folder field, and the presses. */
export function OneClickSection({ visible, again, reading, readError, workspaceProject, framed, onFind, onReadHardware }: { visible: boolean; /** Reads the hardware again; the plan follows through again. */ onReadHardware?: () => Promise<unknown>; again?: unknown; /** The panel's hardware read is under way. */ reading?: boolean; readError?: string; /** The workspace's project, where a teammate starts (New agent's rule). */ workspaceProject?: string; /** The Recommended tab's status head (2026-11-24). */ framed?: boolean; onFind?: () => void }) {
  const [choice, setChoice] = useState<OneClickChoice>({});
  const { report, error, load } = useOneClick(visible, choice, again);
  const { team, load: loadTeam } = useLocalTeam(visible);
  const [busy, setBusy] = useState<Busy>();
  const [refusal, setRefusal] = useState<string>();
  const [list, setList] = useState(false);
  const [folderOpen, setFolderOpen] = useState(false);
  const [hidden, setHidden] = useState<string>();
  const [checking, setChecking] = useState(false);
  const checkAgain = () => {
    setChecking(true);
    setRefusal(undefined);
    void onReadHardware!()
      .catch((e) => setRefusal((e as Error).message))
      .finally(() => (setChecking(false), void load()));
  };
  // a server's Start and Stop are said to every other reader (the Servers tab, the strip, the rail, conversations)
  const act = (b: Busy, fn: () => Promise<unknown>) => {
    setBusy(b);
    setRefusal(undefined);
    void fn()
      .catch((e) => setRefusal((e as Error).message))
      .finally(() => (setBusy(undefined), void load(), b === 'server' || b === 'stop' ? localServersChanged() : undefined));
  };
  const openConversation = (endpoint: string, model: string) => {
    // a layout action: New agent opens with Local · Strata, this server and its model chosen; it starts and sends nothing
    void import('../workspaces/dock').then(({ dock }) => dock.open('new-managed', { provider: 'local', localRuntime: 'strata', localEndpoint: endpoint, localModel: model }, { another: true }));
  };
  return (
    <OneClickCard
      onCheckAgain={onReadHardware ? checkAgain : undefined}
      checking={checking}
      report={report}
      error={error}
      reading={reading}
      readError={readError}
      choice={choice}
      list={list}
      folderOpen={folderOpen}
      busy={busy}
      refusal={refusal}
      hiddenRun={hidden}
      team={team}
      workspaceProject={workspaceProject}
      framed={framed}
      onFind={onFind}
      onAdded={() => void loadTeam()}
      // once a run starts, the model it sets up is the card's status when it ends: "another" is the press's alone
      onSetUp={() => act('start', () => wsApi.startOneClick(choice).then(() => (setHidden(undefined), setChoice(({ another: _another, ...c }) => c))))}
      onRetry={() => act('retry', () => wsApi.retryOneClick())}
      onCancel={() => act('cancel', () => wsApi.cancelOneClick())}
      onStartServer={(id) => act('server', () => wsApi.localProfileAction(id, 'start'))}
      onStopServer={(id) => act('stop', () => wsApi.localProfileAction(id, 'stop'))}
      onOpen={openConversation}
      onList={setList}
      onPick={(model) => (setChoice(({ window: _window, ...c }) => ({ ...c, model, another: true })), setList(false), setHidden(report?.run?.id))}
      // Set it up straight from a row of the list (2026-11-23): that model, on the card chosen, at its longest window
      onPickSetUp={(model) => act('start', () => wsApi.startOneClick({ ...(choice.folder ? { folder: choice.folder } : {}), ...(choice.card ? { card: choice.card } : {}), model, ...(report?.plan.server ? { another: true } : {}) }).then(() => (setHidden(undefined), setList(false), setChoice(({ another: _another, window: _window, ...c }) => ({ ...c, model })))))}
      // the card (2026-11-23): its windows and fit are judged again for it; the window chosen before is dropped
      onCard={(card) => setChoice(({ window: _window, ...c }) => ({ ...c, ...(card ? { card } : { card: undefined }) }))}
      onWindow={(window) => setChoice((c) => ({ ...c, window }))}
      onBack={() => (setChoice(({ folder }) => (folder ? { folder } : {})), setList(false), setFolderOpen(false))}
      onFolderOpen={setFolderOpen}
      onFolder={(folder) => (setChoice((c) => ({ ...c, ...(folder ? { folder } : { folder: undefined }) })), setFolderOpen(false))}
    />
  );
}

export interface CardProps {
  /** Reads this PC's graphics card again (2026-12-23), offered when it is too busy for any model. */
  onCheckAgain?: () => void;
  checking?: boolean;
  report?: OneClickReport;
  error?: string;
  reading?: boolean;
  /** The panel's own hardware read failed: said in place of "not read yet" when nothing can be recommended. */
  readError?: string;
  choice?: OneClickChoice;
  list?: boolean;
  folderOpen?: boolean;
  busy?: Busy;
  refusal?: string;
  /** A finished run the owner moved on from (picked another model): not shown. */
  hiddenRun?: string;
  onSetUp?: () => void;
  onRetry?: () => void;
  onCancel?: () => void;
  onStartServer?: (profileId: string) => void;
  onStopServer?: (profileId: string) => void;
  onOpen?: (endpoint: string, model: string) => void;
  onList?: (open: boolean) => void;
  onPick?: (model: string) => void;
  /** Set it up at once from a row of the list (2026-11-23). */
  onPickSetUp?: (model: string) => void;
  /** The card chosen in the card's own control (2026-11-23), or undefined for the usual choice. */
  onCard?: (card: string | undefined) => void;
  onWindow?: (window: number) => void;
  /** Back to the status card of the model already set up (after Set up another model). */
  onBack?: () => void;
  onFolderOpen?: (open: boolean) => void;
  onFolder?: (folder: string | undefined) => void;
  /** The Local · Strata agents bound to an endpoint (2026-11-23): Add it to my team, or Talk to <name> once one is. */
  team?: LocalTeammate[];
  workspaceProject?: string;
  onAdded?: (t: LocalTeammate) => void;
  /** The Recommended tab (2026-11-24): the card opens by saying what it is, its state and why; onFind goes to Find a model. */
  framed?: boolean;
  onFind?: () => void;
  /** Optional pre-loaded evidence for the status card (for static tests). */
  serverEvidence?: EvidenceView;
}

/**
 * A set-up server's state and why, for Recommended's opening line (review of 2026-11-25, M2): the state in the same words On
 * this PC uses for the same profile (profileStateWords), the why worded by its state, and "Lattice Aspect set it up here"
 * said only of the one-press setup's own profile.
 */
export function serverStatus(s: Pick<NonNullable<OneClickPlan['server']>, 'state' | 'window' | 'own' | 'commandProblem'>): { mark: 'none' | 'here' | 'running' | 'busy' | 'warn'; state: string; why: string } {
  const w = profileStateWords({ state: s.state, startable: true });
  const keeps = s.window ? ` to keep ${tokens(s.window)} tokens in mind` : '';
  const setUp = s.own ? `Lattice Aspect set it up here${keeps}` : `It is set up on this PC${keeps}`;
  const why = s.state === 'running' ? `${setUp}; it is running now.`
    : s.state === 'linked' ? `Something other than Lattice Aspect started it; it answers on this PC${keeps ? `, set up${keeps}` : ''}.`
      : s.state === 'starting' ? `${setUp}; it is starting now.`
        : s.state === 'stopping' ? `${setUp}; it is stopping now.`
          : s.state === 'failed' ? `${setUp}; its last start did not finish, and the card below says why.`
            : s.commandProblem ? `${setUp}; it is not running now, and Start is not available: ${s.commandProblem.replace(/\.$/, '')}.` : `${setUp}; it is not running now: Start runs it.`;
  const mark = w.state === 'running' ? 'running' : w.state === 'failed' ? 'warn' : w.state === 'starting' || w.state === 'stopping' ? 'busy' : 'here';
  return { mark, state: w.says, why };
}

/** What the Recommended tab opens by saying (2026-11-24, the owner: the card must say what it is and why it is there), from
 * the plan and the run as read, never assumed: a status mark, what the model is, and one sentence of why. */
export function recommendedStatus(report: OneClickReport | undefined, showRun: boolean): { mark: 'none' | 'here' | 'running' | 'busy' | 'warn'; state: string; what: string; why: string } | null {
  if (!report) return null;
  const plan = report.plan, run = report.run;
  if (showRun && run) return { mark: oneClickActive(run) ? 'busy' : 'warn', state: oneClickActive(run) ? 'Setting up' : 'Setting up stopped', what: `Lattice Aspect's pick for this PC: ${run.model.name}`, why: oneClickActive(run) ? 'The steps below are under way; Cancel stops them at any step.' : (run.detail ?? 'The step that did not finish says why; Try again resumes it.') };
  if (plan.state === 'server' && plan.server) return { ...serverStatus(plan.server), what: `Set up on this PC: ${plan.server.name}` };
  if (plan.state === 'offer' && plan.model) {
    const m = plan.model;
    // the same words On this PC uses for a downloaded file with no launch profile (review of 2026-11-25, M2)
    return { mark: m.missingBytes ? 'none' : 'here', state: m.missingBytes ? 'Not downloaded yet' : 'Downloaded, not set up', what: m.picked === 'yours' ? `Your choice for this PC: ${m.name}` : `Lattice Aspect's pick for this PC: ${m.name}`, why: m.picked === 'yours' ? 'You chose this model from the list.' : (m.pickedWhy ?? `It fits ${plan.card ? `your ${plan.card}` : 'your graphics card'} with every layer on it.`) };
  }
  if (plan.state === 'none' && plan.cardBusy) return { mark: 'warn', state: 'Not enough free memory', what: 'Your graphics card is busy right now', why: plan.why! };
  if (plan.state === 'none') return { mark: 'warn', state: 'Nothing to recommend yet', what: 'Lattice Aspect has no pick for this PC yet', why: plan.why ?? 'Nothing it knows fits this PC with every layer on its card.' };
  return null;
}

/** The status line the Recommended tab opens with, then a quiet way to look elsewhere. */
export function RecommendedHead({ status, onFind, onCheckAgain, checking }: { status: NonNullable<ReturnType<typeof recommendedStatus>>; onFind?: () => void; /** A busy card (2026-12-23): reads the card again. */ onCheckAgain?: () => void; checking?: boolean }) {
  return (
    <div className="oc-status" role="status" aria-label="What this is">
      <p className="oc-status-line">
        <span className={`oc-status-mark oc-mark-${status.mark}`} aria-hidden />
        <span className="oc-status-state">{status.state}</span>
        <span className="oc-status-what">{status.what}</span>
      </p>
      <p className="oc-status-why">{status.why}</p>
      {onCheckAgain ? (
        <button type="button" className="btn" disabled={checking} onClick={onCheckAgain}>
          {checking ? 'Checking…' : 'Check again'}
        </button>
      ) : null}
      {onFind ? (
        <button type="button" className="ide-link oc-status-find" onClick={onFind}>
          Find a different model
        </button>
      ) : null}
    </div>
  );
}

/** The card as drawn (tests render it directly). */
export function OneClickCard(p: CardProps) {
  const { report } = p;
  const run = report?.run;
  const showRun = !!run && (oneClickActive(run) || (run.state !== 'done' && run.id !== p.hiddenRun));
  const status = p.framed ? recommendedStatus(report, showRun) : null;
  return (
    <section className="oc" aria-label="Set up a local model in one click">
      {status ? <RecommendedHead status={status} onFind={p.onFind} onCheckAgain={report?.plan.cardBusy && !showRun ? p.onCheckAgain : undefined} checking={p.checking} /> : null}
      {p.error ? (
        <p className="sy-bad tiny" role="alert">
          The setup could not be read: {p.error}
        </p>
      ) : !report || (p.reading && report.plan.state !== 'server' && !showRun) ? (
        <Head title="Run an AI model on this PC" lead="Reading this PC's graphics card and what is already set up…" />
      ) : showRun ? (
        <RunView run={run!} plan={report.plan} {...p} />
      ) : report.plan.state === 'server' ? (
        <ServerView plan={report.plan} run={run ?? null} {...p} />
      ) : report.plan.state === 'offer' ? (
        <OfferView plan={report.plan} {...p} />
      ) : report.plan.state === 'none' ? (
        <NoneView plan={report.plan} {...p} />
      ) : (
        <Head title="Run an AI model on this PC" lead="Reading what is already set up…" />
      )}
      {p.refusal ? (
        <p className="sy-bad tiny oc-refusal" role="alert">
          {p.refusal}
        </p>
      ) : null}
      {report?.folderProblem ? <p className="sy-warn tiny">{`That folder was not used: ${report.folderProblem}`}</p> : null}
    </section>
  );
}

function Head({ title, lead, tone, bare }: { title: string; lead?: string; tone?: 'ok' | 'warn'; /** The Recommended tab (2026-11-25): its opening line already names the model and its state, so only the lead is kept. */ bare?: boolean }) {
  if (bare) return lead ? <p className="oc-lead oc-lead-bare">{lead}</p> : null;
  return (
    <div className="oc-head">
      <span className={`oc-icon${tone ? ` oc-icon-${tone}` : ''}`} aria-hidden>
        {tone === 'ok' ? <Check size={18} /> : <Cpu size={18} />}
      </span>
      <div className="oc-head-text">
        <h3 className="oc-title">{title}</h3>
        {lead ? <p className="oc-lead">{lead}</p> : null}
      </div>
    </div>
  );
}

const tokens = (n: number) => n.toLocaleString('en-US');
const gibText = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GiB`;
/** "a", "a and b", "a, b and c"; with a comma inside an item, the last one is set off by a comma too ("a, here, and b"). */
const listed = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')}${xs.some((x) => x.includes(',')) ? ',' : ''} and ${xs[xs.length - 1]}`);

/** The facts strip: what a newcomer needs to decide, each as a label and its value. */
function Facts({ plan }: { plan: OneClickPlan }) {
  const m = plan.model!;
  const f = plan.folders;
  const together = f.models.toLowerCase().startsWith(f.base.toLowerCase()) && (plan.engine?.have || f.engines.toLowerCase().startsWith(f.base.toLowerCase()));
  const space = plan.space;
  return (
    <dl className="oc-facts">
      <div className="oc-fact">
        <dt>Speed here</dt>
        <dd>
          {m.figure ? <b>{m.figure}</b> : <b>Not measured yet</b>}
          <span className="oc-sub">{m.phrase}</span>
          {m.figureNote ? <span className="oc-sub">{m.figureNote}</span> : null}
        </dd>
      </div>
      <div className="oc-fact">
        <dt>Download</dt>
        <dd>
          <b>{plan.downloadBytes ? sizeText(plan.downloadBytes) : 'Nothing'}</b>
          <span className="oc-sub">{plan.downloadBytes ? (m.missingBytes ? `the model${plan.engine && !plan.engine.have ? ' and the program that runs it' : ''}` : 'the program that runs it') : 'everything is already on this PC'}</span>
        </dd>
      </div>
      <div className="oc-fact">
        <dt>Free space</dt>
        <dd>
          {space.length ? (
            space.map((d) => (
              <span key={d.drive} className={d.enough === false ? 'sy-warn' : undefined}>
                <b>{`needs ${sizeText(d.needBytes)} on ${d.drive}`}</b>
                <span className="oc-sub">{d.freeBytes === null ? 'its free space could not be read; the download checks it again' : `${sizeText(d.freeBytes)} free`}</span>
              </span>
            ))
          ) : (
            <>
              <b>None needed</b>
              <span className="oc-sub">nothing is downloaded</span>
            </>
          )}
        </dd>
      </div>
      <div className="oc-fact">
        <dt>Runs on</dt>
        <dd>
          <b>{plan.card ?? 'your graphics card'}</b>
          <span className="oc-sub">{m.windowNeedsChoice ? 'no window fits plainly' : `${tokens(m.window)} tokens of conversation at once`}</span>
        </dd>
      </div>
      <div className="oc-fact oc-fact-wide">
        <dt>Folder</dt>
        <dd>
          <b className="sy-path">{together ? f.base : f.models}</b>
          <span className="oc-sub">{together ? `the model goes in ${tail(f.models, f.base)}${plan.engine && !plan.engine.have ? `, the program in ${tail(f.engines, f.base)}` : ''}` : plan.engine && !plan.engine.have ? `the model; the program goes in ${f.engines}` : 'the model goes here'}</span>
        </dd>
      </div>
    </dl>
  );
}
const tail = (p: string, base: string) => (p.toLowerCase().startsWith(base.toLowerCase()) ? `…${p.slice(base.replace(/[\\/]+$/, '').length)}` : p);

/** One window's line: what it needs on the card, whether it fits with every layer on it, and how that is known (measured
 * on this card or another, an estimate between two measurements, an estimate); a window that went over this card when it
 * was measured here says so, with what it cost. */
export function windowLine(w: OneClickWindow, card?: string): string {
  const need = w.needBytes !== null ? `needs about ${gibText(w.needBytes)}` : 'its memory is not known yet';
  const on = card ? `your ${card}` : 'the card';
  const over = w.spilled ? `does not fit: measured on ${on} at ${tokens(w.spilled.tokens)} tokens, it went over its memory${w.spilled.tokPerSec !== undefined ? ` and ran at about ${Math.round(w.spilled.tokPerSec)} tokens a second` : ''}` : '';
  const fit = over || (w.fits ? (w.tight ? `tight, may spill on ${on}` : `fits on ${on}`) : w.known ? 'does not fit with every layer on the card' : 'whether it fits is read once the file is here');
  return [need, fit, windowHow(w)].filter(Boolean).join(' · ');
}

/** How much it can keep in mind at once (2026-11-22): the ladder as a choice, each window with what it needs on the card and
 * whether it fits; the one chosen for the owner is marked; the model's own limit, or that it is read after the download. */
function WindowChoiceView({ plan, onWindow }: { plan: OneClickPlan; onWindow?: (window: number) => void }) {
  const m = plan.model!;
  const max = m.windowMax ? `The model's own limit is ${tokens(m.windowMax.tokens)} tokens (${m.windowMax.from === 'header' ? 'read from its file' : 'from the catalog'}).` : 'The model\'s own limit is read once it is downloaded: if it is less than the window chosen, the window is lowered to it.';
  return (
    <fieldset className="oc-win">
      <legend className="oc-win-cap">How much it can keep in mind at once</legend>
      <div className="oc-win-list" role="radiogroup" aria-label="How much it can keep in mind at once">
        {m.windows.map((w) => {
          const picked = !m.windowNeedsChoice && w.tokens === m.window;
          return (
            <label key={w.tokens} className={`oc-win-opt${picked ? ' oc-win-on' : ''}${w.fits ? (w.tight ? ' oc-win-tight' : '') : ' oc-win-no'}`} title={w.headline}>
              <input type="radio" name="oc-window" value={w.tokens} checked={picked} onChange={() => onWindow?.(w.tokens)} />
              <span className="oc-win-main">
                <b className="oc-win-n">{`${tokens(w.tokens)} tokens`}</b>
                {!m.windowNeedsChoice && w.tokens === m.windowDefault && !w.tight ? <span className="oc-win-tag">chosen for you</span> : null}
                {w.tight ? <span className="oc-win-tag oc-win-tag-tight">Tight, may spill</span> : null}
                {w.own ? <span className="oc-win-tag">the model's own limit</span> : null}
              </span>
              <span className="oc-win-need">{windowLine(w, plan.card)}</span>
              {w.tight ? <span className="oc-win-tight-note">{TIGHT_WORDS}</span> : null}
              {w.short ? <span className="oc-win-short">{SHORT_WINDOW_WORDS}</span> : null}
            </label>
          );
        })}
      </div>
      <p className="faint tiny oc-win-note">{`${m.windowNote} ${max}`}</p>
      {m.loaded ? (
        <p className="tiny oc-win-loaded" role="note">
          {m.loaded}
        </p>
      ) : null}
    </fieldset>
  );
}

/**
 * The card it runs on, as one small control (2026-11-23; the owner's rule: one press for a newcomer, the complexity
 * optional, and his own daily need is the language model on his 16 GB card while the 32 GB card stays free for ComfyUI):
 * "on the RTX 4080 SUPER" / "on the Radeon AI PRO R9700", shown only when the PC has more than one card. Choosing one judges
 * the model, its windows and its fit again for that card alone.
 */
export function CardChoice({ plan, onCard, words }: { plan: Pick<OneClickPlan, 'cards' | 'cardChosen' | 'card' | 'cardProblem'>; onCard?: (card: string | undefined) => void; /** Find a model's own words for the switch (2026-11-24). */ words?: { label: string; chosen: string; auto: string } }) {
  if (plan.cards.length < 2) return plan.cardProblem ? <p className="sy-warn tiny">{plan.cardProblem}</p> : null;
  const on = plan.cardChosen ?? plan.cards.find((c) => c.name === plan.card)?.id;
  return (
    <div className="oc-cards">
      <div className="seg small" role="radiogroup" aria-label={words?.label ?? 'The card it runs on'}>
        {plan.cards.map((c) => (
          <button key={c.id} type="button" role="radio" aria-checked={on === c.id} aria-pressed={on === c.id} title={`${c.name}${c.totalBytes ? ` · ${gibText(c.totalBytes)}` : ''}${c.freeBytes !== null ? `, ${gibText(c.freeBytes)} free` : ''}`} onClick={() => onCard?.(c.id)}>
            {`on the ${c.short}`}
          </button>
        ))}
      </div>
      <span className="faint tiny">{plan.cardChosen ? (words?.chosen ?? 'You chose this card: the model, its windows and its fit are judged for it alone.') : (words?.auto ?? 'Chosen for you: the card with the most room for this model. The other keeps its memory free.')}</span>
      {plan.cardProblem ? <span className="sy-warn tiny">{plan.cardProblem}</span> : null}
    </div>
  );
}

/** One row's few words: on this PC or its download size, the figure or that it is not measured, and the longest window it
 * keeps on its card. */
export function pickWords(c: OneClickPick): string {
  const size = c.here ? 'on this PC' : `${sizeText(c.bytes)} to download`;
  const keeps = c.window ? `${c.windowFits ? 'keeps' : c.windowTight ? 'tight, may spill at' : 'fit not known at'} ${tokens(c.window)} tokens${c.card ? ` on the ${c.card}` : ''}` : '';
  return [size, c.figure ? `${c.figure}, ${c.phrase}` : c.phrase, keeps].filter(Boolean).join(' · ');
}

/** Choose another model (2026-11-23): every model that fits a card here (on the card chosen, when one is), each with Set it
 * up, which starts at once at its longest window, and Show me first, which puts it on the card. */
export function PicksList({ plan, picked, onPick, onPickSetUp, busy }: { plan: OneClickPlan; picked?: string; onPick?: (model: string) => void; onPickSetUp?: (model: string) => void; busy?: Busy }) {
  const chosenCard = plan.cardChosen ? plan.cards.find((c) => c.id === plan.cardChosen) : undefined;
  if (!plan.choices.length) return <p className="faint tiny">{`No model Lattice Aspect knows fits ${chosenCard ? `your ${chosenCard.name}` : 'a graphics card on this PC'}${chosenCard && plan.cards.length > 1 ? ': choose the other card' : ''}.`}</p>;
  return (
    <div className="oc-picks">
      <p className="faint tiny">{`Every model that fits ${chosenCard ? `your ${chosenCard.name}` : 'a card on this PC'}, largest first: the catalog's, and the model files in your library.`}</p>
      <ul className="oc-pick-list" aria-label="Models that fit">
        {plan.choices.map((c) => (
          <li key={c.id} className={`oc-pick${c.id === picked ? ' oc-pick-on' : ''}`}>
            <div className="oc-pick-main">
              <b>{c.name}</b>
              <span className="faint tiny">{pickWords(c)}</span>
            </div>
            {c.id === picked ? (
              <span className="faint tiny">Chosen</span>
            ) : (
              <span className="oc-pick-acts">
                <button type="button" className="btn sm primary" aria-label={`Set up ${c.name}`} disabled={!!busy} onClick={() => onPickSetUp?.(c.id)}>
                  Set it up
                </button>
                <button type="button" className="btn sm ghost" aria-label={`Show ${c.name} first`} onClick={() => onPick?.(c.id)}>
                  Show me first
                </button>
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The steps it will take, each with its size; a skipped one says why, faint. */
function PlannedSteps({ steps }: { steps: PlannedStep[] }) {
  return (
    <ol className="oc-plan" aria-label="What Set it up will do">
      {steps.map((s, i) => (
        <li key={s.id} className={s.skip ? 'oc-skip' : undefined} title={s.title}>
          <span className="oc-n" aria-hidden>
            {s.skip ? <Check size={11} /> : i + 1}
          </span>
          <span className="oc-does">
            {s.skip ? <span className="faint">{s.skip}</span> : s.does}
          </span>
          {s.bytes ? <span className="oc-size">{sizeText(s.bytes)}</span> : null}
        </li>
      ))}
    </ol>
  );
}

function Quiet(p: CardProps & { plan: OneClickPlan; listLabel?: string }) {
  return (
    <>
      <button type="button" className="ide-link" aria-expanded={!!p.list} onClick={() => p.onList?.(!p.list)}>
        {p.list ? 'Close the list' : p.listLabel ?? 'Choose another model'}
      </button>
      {p.plan.state === 'offer' ? (
        <button type="button" className="ide-link" aria-expanded={!!p.folderOpen} onClick={() => p.onFolderOpen?.(!p.folderOpen)}>
          Change the folder
        </button>
      ) : null}
    </>
  );
}

function OfferView(p: CardProps & { plan: OneClickPlan }) {
  const { plan } = p;
  const m = plan.model!;
  return (
    <>
      <Head title={`Run ${m.name} on this PC`} lead={`One click sets it up: ${listed([m.missingBytes ? `it downloads ${m.name}` : `it uses ${m.name}, already here`, ...(plan.engine && !plan.engine.have ? ['gets the free program that runs it'] : []), `starts it on ${plan.card ? `your ${plan.card}` : 'your graphics card'}`])}. ${p.framed ? '' : m.picked === 'yours' ? 'You chose this model.' : m.pickedWhy ?? ''}`.trim()} bare={p.framed} />
      {/* framed (the Recommended tab): the why is said once, in the opening line above */}
      <Facts plan={plan} />
      <CardChoice plan={plan} onCard={p.onCard} />
      <WindowChoiceView plan={plan} onWindow={p.onWindow} />
      <PlannedSteps steps={plan.steps} />
      {m.extra ? <p className="faint tiny">{m.extra}</p> : null}
      {m.sameName ? <p className="faint tiny">{m.sameName}</p> : null}
      <div className="oc-acts">
        <button type="button" className="btn primary oc-go" disabled={!!plan.blocked || !!p.busy} onClick={p.onSetUp}>
          {p.busy === 'start' ? 'Starting…' : 'Set it up'}
        </button>
        <Quiet {...p} />
        {plan.server ? (
          <button type="button" className="ide-link" onClick={p.onBack}>
            {`Back to ${plan.server.name}`}
          </button>
        ) : null}
      </div>
      {plan.blocked ? (
        <p className="sy-warn tiny" role="status">
          {plan.blocked}
        </p>
      ) : (
        <p className="faint tiny">Nothing is downloaded, installed or started until you click Set it up, and Cancel stops it at any step. It never sends anything to the model.</p>
      )}
      {p.folderOpen ? <FolderField current={p.choice?.folder} base={plan.folders.base} onFolder={p.onFolder} onClose={() => p.onFolderOpen?.(false)} /> : null}
      {p.list ? <PicksList plan={plan} picked={m.id} onPick={p.onPick ?? NOOP} onPickSetUp={p.onPickSetUp} busy={p.busy} /> : null}
    </>
  );
}

function NoneView(p: CardProps & { plan: OneClickPlan }) {
  const { plan } = p;
  return (
    <>
      {/* framed: the opening line already says there is no pick and why */}
      <Head title="Run an AI model on this PC" lead={p.framed && !p.readError ? undefined : p.readError && /has not been read yet/.test(plan.why ?? '') ? `This PC's hardware could not be read (${p.readError.replace(/\.$/, '')}), so Lattice Aspect cannot recommend a model. Check again at the foot of Advanced, or choose one from the list.` : plan.why} tone="warn" bare={p.framed} />
      <CardChoice plan={plan} onCard={p.onCard} />
      {plan.choices.length || plan.cards.length > 1 ? (
        <div className="oc-acts">
          <Quiet {...p} listLabel="Choose a model from the list" />
          {plan.server ? (
            <button type="button" className="ide-link" onClick={p.onBack}>
              {`Back to ${plan.server.name}`}
            </button>
          ) : null}
        </div>
      ) : null}
      {p.list ? <PicksList plan={plan} onPick={p.onPick ?? NOOP} onPickSetUp={p.onPickSetUp} busy={p.busy} /> : null}
    </>
  );
}

/** Change the folder: a full path; the model goes in its models folder and the program in its engines folder. */
function FolderField({ current, base, onFolder, onClose }: { current?: string; base: string; onFolder?: (folder: string | undefined) => void; onClose: () => void }) {
  const [text, setText] = useState(current ?? base);
  const problem = text.trim() ? folderNameProblem(text) : undefined;
  return (
    <form className="oc-folder" aria-label="Change the folder" onSubmit={(e) => (e.preventDefault(), !problem && text.trim() ? onFolder?.(text.trim()) : undefined)}>
      <label className="oc-folder-field">
        <span className="lp-cap">Folder</span>
        <input className="input" value={text} maxLength={300} spellCheck={false} onChange={(e) => setText(e.target.value)} />
      </label>
      <BrowsePath initialPath={text} onPick={setText} />
      <button type="submit" className="btn sm" disabled={!!problem || !text.trim()}>
        Use this folder
      </button>
      {current ? (
        <button type="button" className="btn sm ghost" onClick={() => onFolder?.(undefined)}>
          Back to the usual folder
        </button>
      ) : (
        <button type="button" className="btn sm ghost" onClick={onClose}>
          Keep this one
        </button>
      )}
      <p className={`tiny ${problem ? 'sy-warn' : 'faint'}`}>{problem ?? 'Lattice Aspect makes it, with a models folder and an engines folder inside, only when you click Set it up.'}</p>
    </form>
  );
}

const STEP_MARK: Record<OneClickRunView['steps'][number]['state'], string> = { waiting: 'later', running: 'running', done: 'done', skipped: 'done', failed: 'failed', stopped: 'stopped' };

/** A run: every step with its mark and line, the one under way with its progress, then Cancel, or Try again after a stop. */
function RunView(p: CardProps & { run: OneClickRunView; plan: OneClickPlan }) {
  const { run } = p;
  const active = oneClickActive(run);
  return (
    <>
      <Head
        title={active ? `Setting up ${run.model.name}` : run.state === 'failed' ? `Setting up ${run.model.name} stopped` : run.state === 'cancelled' ? `Setting up ${run.model.name} was cancelled` : `Setting up ${run.model.name} stopped`}
        lead={active ? 'The steps run one after another. It carries on whether this panel is open or closed.' : run.detail}
        {...(active ? {} : { tone: 'warn' as const })}
      />
      <ol className="ls-steps oc-run" aria-label="Setup steps">
        {run.steps.map((s, i) => (
          <li key={s.id} className={`ls-step ls-${s.state === 'skipped' ? 'done' : s.state === 'waiting' ? 'later' : s.state}${run.step === s.id ? ' ls-current' : ''}`} aria-label={`Step ${i + 1}: ${ONECLICK_STEP_WORDS[s.id]}, ${STEP_MARK[s.state]}`}>
            <span className="ls-mark" aria-hidden>
              {s.state === 'done' || s.state === 'skipped' ? <Check size={12} /> : s.state === 'running' ? <span className="ag-spinner sm" /> : i + 1}
            </span>
            <div className="ls-main">
              <div className="ls-head">
                <b className="ls-title">{ONECLICK_STEP_WORDS[s.id]}</b>
                {s.detail ? <span className={`ls-says${s.state === 'failed' ? ' sy-bad' : s.state === 'skipped' ? ' faint' : ''}`} title={s.title}>{s.detail}</span> : null}
              </div>
              {s.state === 'running' && s.progress ? <Progress p={s.progress} /> : null}
            </div>
          </li>
        ))}
      </ol>
      <div className="oc-acts">
        {active ? (
          <button type="button" className="btn" disabled={!!p.busy} onClick={p.onCancel}>
            {p.busy === 'cancel' ? 'Cancelling…' : 'Cancel'}
          </button>
        ) : (
          <>
            <button type="button" className="btn primary oc-go" disabled={!!p.busy || !!p.plan.blocked} onClick={p.onRetry}>
              {p.busy === 'retry' ? 'Trying again…' : 'Try again'}
            </button>
            <Quiet {...p} />
          </>
        )}
      </div>
      {!active && p.plan.blocked ? <p className="sy-warn tiny">{p.plan.blocked}</p> : null}
      {p.list ? <PicksList plan={p.plan} picked={run.model.id} onPick={p.onPick ?? NOOP} onPickSetUp={p.onPickSetUp} busy={p.busy} /> : null}
    </>
  );
}

function Progress({ p }: { p: { doneBytes: number; totalBytes: number | null; what?: string } }) {
  const pct = p.totalBytes ? Math.max(0, Math.min(100, (100 * p.doneBytes) / p.totalBytes)) : null;
  return (
    <div className="oc-progress">
      <div className="sy-bar" role="progressbar" aria-label={p.what ? `Progress of ${p.what}` : 'Progress'} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct === null ? undefined : Math.round(pct)}>
        <i style={{ width: `${pct ?? 0}%` }} />
      </div>
      <p className="tiny faint">{`${sizeText(p.doneBytes)}${p.totalBytes ? ` of ${sizeText(p.totalBytes)}` : ''}${pct !== null ? ` · ${pct.toFixed(pct >= 10 ? 0 : 1)} %` : ''}${p.what ? ` · ${p.what}` : ''}`}</p>
    </div>
  );
}

/** A model already set up: running with Add it to my team (or Talk to the agent already on it) and Stop, starting, or not
 * running with its own Start. New agent stays one quiet link away, for choosing the agent's settings first. */
function ServerView(p: CardProps & { plan: OneClickPlan; run: OneClickRunView | null }) {
  const [evOpen, setEvOpen] = useState(false);
  const s = p.plan.server!;
  const up = s.state === 'running' || s.state === 'linked';
  const justDone = p.run?.state === 'done' && p.run.facts.profileId === s.profileId;
  const keeps = s.window ? ` It keeps ${tokens(s.window)} tokens of conversation in mind at once.` : '';
  const mate = p.team?.find((t) => t.endpoint === s.endpoint);
  const talk = mate ? ` It is on your team as ${mate.title}: talk to it there.` : ` Add it to your team to talk to it. ${ADD_TO_TEAM_NOTE}`;
  return (
    <>
      {up ? (
        <Head title={`${s.name} is running on this PC`} lead={`${justDone ? 'Set up and started. ' : ''}Only this PC can reach it.${keeps}${talk}`} tone="ok" bare={p.framed} />
      ) : s.state === 'starting' ? (
        <Head title={`${s.name} is starting`} lead="It is loading onto your graphics card. This can take a minute the first time." bare={p.framed} />
      ) : s.state === 'failed' ? (
        <Head title={`${s.name} did not start`} lead={s.detail} tone="warn" bare={p.framed} />
      ) : (
        <Head title={`${s.name} is set up, not running`} lead={s.commandProblem ? `Start is not available: ${s.commandProblem.replace(/\.$/, '')}. Its settings are under Advanced › Servers.` : `Start it to use it.${mate ? ` ${mate.title}, on your team, waits for it: its conversation says its model is not running until it is started.` : ''} It stops when Lattice Aspect closes, and starts again only when you click Start.`} bare={p.framed} />
      )}
      {s.state === 'failed' && s.lines?.length ? (
        <pre className="tiny oc-lines" aria-label="Last lines of its log">
          {s.lines.join('\n')}
        </pre>
      ) : null}
      <div className="oc-acts">
        {up ? (
          <>
            <AddToTeam endpoint={s.endpoint} name={s.name} team={p.team} workspaceProject={p.workspaceProject} onAdded={p.onAdded} />
            {s.state === 'running' ? (
              <button type="button" className="btn" disabled={!!p.busy} onClick={() => p.onStopServer?.(s.profileId)}>
                {p.busy === 'stop' ? 'Stopping…' : 'Stop'}
              </button>
            ) : null}
            <button type="button" className="ide-link" onClick={() => p.onOpen?.(s.endpoint, s.model)} title="New agent, with this server and its model chosen: its permissions, project and first message are yours to set before Start">
              Choose its settings first
            </button>
          </>
        ) : s.state === 'starting' || s.state === 'stopping' ? (
          <button type="button" className="btn primary oc-go" disabled>
            <span className="ag-spinner sm" aria-hidden /> {s.state === 'stopping' ? 'Stopping…' : 'Starting…'}
          </button>
        ) : s.startable ? (
          <button type="button" className="btn primary oc-go" disabled={!!p.busy} onClick={() => p.onStartServer?.(s.profileId)}>
            {p.busy === 'server' ? 'Starting…' : s.state === 'failed' ? 'Try again' : 'Start it'}
          </button>
        ) : null}
        {s.evidence ? (
          <button type="button" className="ide-link" aria-expanded={evOpen || !!p.serverEvidence} onClick={() => setEvOpen((o) => !o)}>
            Evidence
          </button>
        ) : null}
        <Quiet {...p} listLabel="Set up another model" />
      </div>
      {p.serverEvidence ? (
        <EvidenceSheets view={p.serverEvidence} />
      ) : evOpen && s.evidence ? (
        <EvidenceDrawer query={s.evidence} open={evOpen} onClose={() => setEvOpen(false)} />
      ) : null}
      {p.list ? <PicksList plan={p.plan} onPick={p.onPick ?? NOOP} onPickSetUp={p.onPickSetUp} busy={p.busy} /> : null}
    </>
  );
}

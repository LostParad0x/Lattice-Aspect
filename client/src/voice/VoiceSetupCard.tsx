import { useCallback, useEffect, useRef, useState } from 'react';
import { AudioLines, Check, CircleAlert, Cpu, FolderOpen, Settings2, Volume2 } from 'lucide-react';
import type { ModuleState } from '@shared/modules';
import type { TalkBrainRuntime } from '@shared/voice';
import { setupRunActive, setupSize, voiceCardDetails, type SetupEngine, type VoiceSetupBrainChoice, type VoiceSetupCardChoice, type VoiceSetupPlan, type VoiceSetupReport, type VoiceSetupRunView, type VoiceSetupStep, type VoiceSetupVoiceChoice } from '@shared/voice-setup';
import { request } from '../api';
import { setModules } from '../modules';
import { BrowsePath } from '../setup/BrowsePath';
import { voiceApi, type SetupQuery } from './voice-api';

/**
 * The one-press voice setup's card (2026-11-23; shared/voice-setup.ts makes the plan, server/voice/setup.ts reads and
 * presses; docs/voice/README.md, "Set up voice in one press"). The first thing in the Voice panel: in plain words, what a
 * talk call needs on this PC and what is already here (hearing, the speech program and its model, the voice, the brain),
 * which speech program fits this PC's cards and what it needs in measured figures, what one press of Set up voice writes and
 * what it would download with its size. One button, Set up voice. Use the other speech program, when both fit, and Look
 * again are quiet links. Once everything is in place the card says so in one line and points at the call's own Start,
 * which it never presses. Nothing here starts a speech server, a brain or a call: the plan is a GET that reads state, and
 * the press only writes the voice settings its steps name.
 */

type Busy = 'press' | 'look' | 'cancel' | undefined;

/** The plan, read when shown and again whenever the owner's choice changes. */
export function useVoiceSetup(choice: SetupQuery) {
  const [report, setReport] = useState<VoiceSetupReport>();
  const [error, setError] = useState<string>();
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);
  const { engine, card, voice, brain, folder } = choice;
  const load = useCallback((fresh = false) => voiceApi.setup({ ...(engine ? { engine } : {}), ...(card ? { card } : {}), ...(voice ? { voice } : {}), ...(brain ? { brain } : {}), ...(folder ? { folder } : {}), ...(fresh ? { fresh } : {}) })
    .then((r) => { if (live.current) { setReport(r); setError(undefined); } }).catch((e) => { if (live.current) setError((e as Error).message); }), [engine, card, voice, brain, folder]);
  useEffect(() => { void load(); }, [load]);
  // a download under way is followed every second
  useEffect(() => {
    if (!setupRunActive(report?.run)) return;
    const t = setInterval(() => void load(), 1000);
    return () => clearInterval(t);
  }, [report?.run, load]);
  return { report, error, load, setReport };
}

/** The card with its state: the owner's choice of card, program and folder, and the presses. */
export function VoiceSetupSection({ open: controlledOpen, onOpen: onControlledOpen, onOpenModules, onOpenLocalModels, onOpenSettings, onStartCall, canStart, onPressed }: { open?: boolean; onOpen?: (open: boolean) => void; onOpenModules?: () => void; onOpenLocalModels?: () => void; onOpenSettings?: () => void; onStartCall?: () => void; canStart?: boolean; /** The press wrote settings: the voice status is read again. */ onPressed?: () => void }) {
  const [choice, setChoice] = useState<SetupQuery>({});
  const { report, error, load, setReport } = useVoiceSetup(choice);
  const [busy, setBusy] = useState<Busy>();
  const [refusal, setRefusal] = useState<string>();
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen !== undefined ? controlledOpen : localOpen;
  const setOpen = (next: boolean) => { setLocalOpen(next); onControlledOpen?.(next); };
  const [pressed, setPressed] = useState(false);
  // V8: turning Voice talk on takes effect live on the service; refresh client module state so Settings and Voice update immediately
  const refreshModules = useCallback(() => {
    void request<{ modules?: ModuleState[] }>('GET', '/api/health')
      .then((h) => { if (h?.modules) setModules(h.modules); })
      .catch(() => undefined);
  }, []);
  const press = () => {
    if (!report) return;
    setBusy('press'); setRefusal(undefined);
    voiceApi.pressSetup({ ...choice, ...(report.plan.downloads.length ? { downloads: report.plan.downloads.map((d) => d.id) } : {}) })
      .then((r) => { setReport(r); setOpen(false); setPressed(true); refreshModules(); onPressed?.(); })
      .catch((e) => setRefusal((e as Error).message))
      .finally(() => setBusy(undefined));
  };
  const look = () => { setBusy('look'); setRefusal(undefined); void load(true).finally(() => setBusy(undefined)); };
  const cancel = () => { setBusy('cancel'); setRefusal(undefined); voiceApi.cancelSetup().then(setReport).catch((e) => setRefusal((e as Error).message)).finally(() => setBusy(undefined)); };
  // a download that ends writes its paths into the settings: the voice status and module state are read again once
  const ran = useRef<string | undefined>(undefined);
  useEffect(() => { const r = report?.run; if (r && r.state === 'done' && ran.current !== r.id) { ran.current = r.id; refreshModules(); onPressed?.(); } }, [report?.run, refreshModules, onPressed]);
  return (
    <VoiceSetupCard
      report={report} error={error} busy={busy} refusal={refusal} open={open} onOpen={setOpen} canStart={canStart} pressed={pressed}
      onPress={press} onLook={look} onCancel={cancel}
      onEngine={(engine) => setChoice((c) => ({ ...c, engine }))}
      onCard={(card) => setChoice((c) => ({ ...c, card, engine: undefined }))}
      onVoice={(voice) => setChoice((c) => ({ ...c, voice }))}
      onBrain={(brain) => setChoice((c) => ({ ...c, brain }))}
      onChooseFolder={folder => setChoice(c => ({ ...c, folder }))}
      onOpenModules={onOpenModules} onOpenLocalModels={onOpenLocalModels} onOpenSettings={onOpenSettings} onStartCall={onStartCall}
    />
  );
}

export interface VoiceSetupCardProps {
  report?: VoiceSetupReport;
  error?: string;
  busy?: Busy;
  refusal?: string;
  /** A ready card shows the full setup view only when opened (e.g. via the Voice setup button). */
  open?: boolean;
  onOpen?: (open: boolean) => void;
  onPress?: () => void;
  onLook?: () => void;
  /** Cancel the press's downloads (what was downloaded is kept). */
  onCancel?: () => void;
  onEngine?: (engine: SetupEngine) => void;
  /** Choose a graphics card first on multi-GPU PCs (never a typed device field). */
  onCard?: (card: string) => void;
  /** Choose the single voice calls speak with (V7). */
  onVoice?: (voice: string) => void;
  /** Choose the brain (Codex, Claude Code, or a running local model) before pressing Set up voice (V9). */
  onBrain?: (brain: TalkBrainRuntime) => void;
  /** Native Browse folder picker for changing where voice downloads go (never a typed path). */
  onChooseFolder?: (folder: string) => void;
  onBrowseFolder?: () => void;
  onOpenModules?: () => void;
  onOpenLocalModels?: () => void;
  onOpenSettings?: () => void;
  onStartCall?: () => void;
  /** The call's own Start may be pressed now (no blocker, no call running). */
  canStart?: boolean;
  /** Set up voice was pressed and wrote the settings while this card was open. */
  pressed?: boolean;
}

const ENGINE_NAME: Record<string, string> = { speechcpp: 'speech.cpp', audiocpp: 'audio.cpp', kokoro: 'Kokoro-82M (CPU)', 'openai-compatible': 'Your speech server' };

/** The card as drawn (tests render it directly). */
export function VoiceSetupCard(p: VoiceSetupCardProps) {
  const { report } = p;
  const run = report?.run;
  // a download under way, or one that stopped short while there is still something to download, is the card
  const showRun = !!run && (setupRunActive(run) || (run.state !== 'done' && report?.plan.state === 'offer'));
  return (
    <section className="oc vs-card" aria-label="Set up voice in one click">
      {p.error ? (
        <p className="sy-bad tiny" role="alert">{`Couldn’t read the voice setup: ${p.error}`}</p>
      ) : !report || report.plan.state === 'reading' ? (
        <Head title="Set up voice" lead={report?.plan.engine.why ?? 'Reading this PC’s graphics cards and looking for what is already here…'} />
      ) : showRun ? (
        <RunView run={run!} plan={report.plan} {...p} />
      ) : report.plan.state === 'ready' ? (
        <ReadyView plan={report.plan} {...p} />
      ) : (
        <OfferView plan={report.plan} {...p} />
      )}
      {p.refusal ? <p className="sy-bad tiny oc-refusal" role="alert">{p.refusal}</p> : null}
      {report?.folderProblem ? <p className="sy-warn tiny">{`That folder wasn’t used: ${report.folderProblem}`}</p> : null}
    </section>
  );
}

function Head({ title, lead, tone }: { title: string; lead?: string; tone?: 'ok' | 'warn' }) {
  return (
    <div className="oc-head">
      <span className={`oc-icon${tone ? ` oc-icon-${tone}` : ''}`} aria-hidden>{tone === 'ok' ? <Check size={18} /> : tone === 'warn' ? <CircleAlert size={18} /> : <AudioLines size={18} />}</span>
      <div className="oc-head-text">
        <h3 className="oc-title">{title}</h3>
        {lead ? <p className="oc-lead">{lead}</p> : null}
      </div>
    </div>
  );
}

/** Card picker on multi-GPU PCs (the owner’s 2026-11-27 rule): choose the graphics card first, then see only what works on it.
 * V6: unmistakably highlights the selected card with accent fill + Selected check pill, no duplicate card name, no clashing heading numbers. */
function CardStep({ card, busy, onCard }: { card: VoiceSetupCardChoice; busy?: Busy; onCard?: (card: string) => void }) {
  const fitTag = (c: VoiceSetupCardChoice['cards'][number]) => {
    if (c.isCpu) return 'CPU only · 350 MB';
    if (c.fitsSpeechCpp) return 'Fits speech.cpp (Drama 3) or Kokoro';
    if (c.fitsAudioCpp) return 'Kokoro on CPU first (audio.cpp laggy on 16 GB)';
    return 'Uses Kokoro on CPU';
  };
  return (
    <div className="vs-card-step">
      <p className="vs-step-heading">Choose where voice runs</p>
      {card.savedLegacy ? <p className="sy-warn tiny">{card.reason}</p> : <p className="faint tiny">{card.reason}</p>}
      <div className="vs-card-list" role="radiogroup" aria-label="Graphics card">
        {card.cards.map((c, idx) => {
          const selected = !card.savedLegacy && ((card.chosenId && c.id === card.chosenId) || c.name === card.chosen);
          const details = c.isCpu ? 'Uses no graphics memory · Apache-2.0' : voiceCardDetails(c);
          return (
            <button
              key={c.id ?? `${c.name}-${idx}`}
              type="button"
              role="radio"
              aria-checked={selected}
              className={`vs-card-opt${selected ? ' is-selected' : ''}`}
              disabled={!!busy}
              onClick={() => onCard?.(c.name)}
            >
              <span className="vs-card-opt-main">
                <b>{c.name}</b>
                {details ? <span className="vs-card-opt-sub">{details}</span> : null}
              </span>
              <span className="vs-card-opt-right">
                <span className="vs-card-opt-tag">{fitTag(c)}</span>
                {selected ? <span className="vs-card-picked"><Check size={12} aria-hidden /> Selected</span> : null}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Single-voice picker (V7): a short list of named voices so every sentence of every call holds the same voice,
 * with local browser playback for any .wav already on this PC (starts no speech server or GPU process). */
function VoiceChoiceRow({ voice, busy, onVoice }: { voice: VoiceSetupVoiceChoice; busy?: Busy; onVoice?: (v: string) => void }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const selected = voice.options.find((o) => o.id === voice.chosen) ?? voice.options[0];
  useEffect(() => () => { audioRef.current?.pause(); }, []);
  const canPreview = Boolean(selected?.previewable && (selected.path || selected.source === 'kokoro'));
  const preview = () => {
    if (!selected || !canPreview) return;
    if (playing && audioRef.current) { audioRef.current.pause(); setPlaying(false); return; }
    const el = audioRef.current ?? new Audio();
    audioRef.current = el;
    el.src = selected.source === 'kokoro' ? voiceApi.kokoroSampleUrl(selected.id) : voiceApi.voiceSampleUrl(selected.path!);
    el.onended = () => setPlaying(false);
    el.onerror = () => setPlaying(false);
    setPlaying(true);
    void el.play().catch(() => setPlaying(false));
  };
  return (
    <div className="vs-voice-step">
      <p className="vs-step-heading">Choose the voice</p>
      <div className="vs-voice-row">
        <select
          aria-label="Voice"
          value={voice.chosen}
          disabled={!!busy}
          onChange={(e) => { audioRef.current?.pause(); setPlaying(false); onVoice?.(e.target.value); }}
        >
          {voice.options.map((o) => (
            <option key={o.id} value={o.id}>{`${o.name} — ${o.description}`}</option>
          ))}
        </select>
        {canPreview ? (
          <button type="button" className="btn sm ghost" disabled={!!busy} onClick={preview}>
            <Volume2 size={13} aria-hidden /> {playing ? 'Stop sample' : 'Play sample'}
          </button>
        ) : null}
      </div>
      <p className="faint tiny">
        {canPreview
          ? (selected?.source === 'kokoro'
              ? 'Synthesizes a short sample on your processor without starting a speech server.'
              : 'Plays the reference recording in this window without starting a speech server.')
          : 'The same voice is used for every sentence of every call. Play sample works once downloaded (nothing fetches until you click Set up voice).'}
      </p>
    </div>
  );
}

/** First-class brain picker (V9): every ready runtime on this PC, with one highlighted and why, plain subscription usage,
 * and one press to change before downloading. */
function BrainStep({ brain, busy, onBrain }: { brain: VoiceSetupBrainChoice; busy?: Busy; onBrain?: (brain: TalkBrainRuntime) => void }) {
  return (
    <div className="vs-card-step">
      <p className="vs-step-heading">Choose the brain</p>
      <p className="faint tiny">{brain.reason}</p>
      <div className="vs-card-list" role="radiogroup" aria-label="Brain">
        {brain.options.map((b) => {
          const selected = brain.chosen === b.id;
          return (
            <button
              key={b.id}
              type="button"
              role="radio"
              aria-checked={selected}
              className={`vs-card-opt${selected ? ' is-selected' : ''}`}
              disabled={!!busy}
              onClick={() => onBrain?.(b.id)}
            >
              <span className="vs-card-opt-main">
                <b>{b.name}</b>
                <span className="vs-card-opt-sub">{b.summary}</span>
              </span>
              <span className="vs-card-opt-right">
                <span className="vs-card-opt-tag">{b.tag}</span>
                {selected ? <span className="vs-card-picked"><Check size={12} aria-hidden /> Selected</span> : null}
              </span>
            </button>
          );
        })}
      </div>
      <p className="faint tiny">{brain.usageNote}</p>
    </div>
  );
}

/** Plain table of every download: what it does, whether it runs on CPU or the chosen GPU, and its size (F6). */
function DownloadsTable({ downloads }: { downloads: VoiceSetupPlan['downloads'] }) {
  if (!downloads.length) return null;
  return (
    <table className="vs-dl-table ui-table" aria-label="What will be downloaded">
      <thead>
        <tr>
          <th scope="col">Item</th>
          <th scope="col">What it does</th>
          <th scope="col">Runs on</th>
          <th scope="col" className="vs-dl-size">Size</th>
        </tr>
      </thead>
      <tbody>
        {downloads.map((d) => (
          <tr key={`${d.id}-${d.name}`}>
            <td><b>{d.name}</b>{d.note ? <div className="faint tiny">{d.note}</div> : null}</td>
            <td>{d.role}</td>
            <td>{d.runsOn}</td>
            <td className="vs-dl-size">{setupSize(d.bytes)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** The facts a newcomer needs: chosen engine for this card, free memory & display note, brain, folder with Browse, space and time. */
function Facts({ plan, report, busy, onBrowseFolder, onChooseFolder }: { plan: VoiceSetupPlan; report?: VoiceSetupReport; busy?: Busy; onBrowseFolder?: () => void; onChooseFolder?: (folder: string) => void }) {
  const e = plan.engine;
  const brain = plan.steps.find((s) => s.id === 'brain');
  return (
    <dl className="oc-facts">
      <div className="oc-fact">
        <dt>Speech</dt>
        <dd>
          <b>{e.id ? `${ENGINE_NAME[e.id] ?? e.id}${e.id === 'speechcpp' || e.id === 'audiocpp' ? ' · Drama 3' : ''}` : 'No measured local voice fits'}</b>
          {e.licence ? <span className="oc-sub">{e.id === 'kokoro' ? `Kokoro-82M is under ${e.licence} (espeak-ng-data excluded)` : `Drama 3 is under the ${e.licence}`}</span> : null}
        </dd>
      </div>
      {plan.card ? (
        <div className="oc-fact">
          <dt>{e.id === 'kokoro' ? 'Runs on' : 'Graphics card'}</dt>
          <dd>
            <b>{e.id === 'kokoro' ? 'Processor (CPU)' : plan.card.chosen}</b>
            {e.id !== 'kokoro' && !plan.card.stepRequired && plan.card.cards[0] ? <span className="oc-sub">{voiceCardDetails(plan.card.cards[0])}</span> : null}
            {e.id !== 'kokoro' && plan.card.displayNote ? <span className="oc-sub">{plan.card.displayNote}</span> : null}
            {plan.card.memoryNote ? <span className="oc-sub">{plan.card.memoryNote}</span> : null}
          </dd>
        </div>
      ) : null}
      {plan.voice ? (
        <div className="oc-fact">
          <dt>Voice</dt>
          <dd>
            <b>{plan.voice.chosenName}</b>
            <span className="oc-sub">One voice for every sentence</span>
          </dd>
        </div>
      ) : null}
      <div className="oc-fact">
        <dt>Brain</dt>
        <dd>
          <b>{brain?.state === 'missing' ? 'None ready yet' : (plan.brain?.chosenName ?? brainWords(brain))}</b>
          <span className="oc-sub">{plan.brain && brain?.state !== 'missing' ? plan.brain.usageNote : (brain?.state === 'set' ? 'set when you click Set up voice' : brain?.state === 'ready' ? 'already set' : 'see below')}</span>
        </dd>
      </div>
      {plan.state === 'offer' ? (
        <div className="oc-fact">
          <dt>Download</dt>
          <dd>
            <b>{plan.downloadBytes ? setupSize(plan.downloadBytes) : 'Nothing'}</b>
            <span className="oc-sub">{plan.downloadBytes ? andList(plan.downloads.map((d) => d.name)) : 'only settings are written'}</span>
          </dd>
        </div>
      ) : null}
      {plan.downloads.length && report?.folder ? (
        <div className="oc-fact oc-fact-wide">
          <dt>Download folder</dt>
          <dd>
            <div className="vs-folder-row">
              <span className="mono">{report.folder}</span>
              {onChooseFolder ? <BrowsePath disabled={!!busy} initialPath={report.folder} onPick={onChooseFolder} /> : onBrowseFolder ? <button type="button" className="btn sm ghost" disabled={!!busy} onClick={onBrowseFolder}><FolderOpen size={13} aria-hidden /> Browse…</button> : null}
            </div>
            {report.isolatedFolder ? <span className="oc-sub">Separate trial folder (nothing is saved to your user folder).</span> : null}
          </dd>
        </div>
      ) : null}
      {plan.space ? (
        <div className="oc-fact">
          <dt>Free space</dt>
          <dd className={plan.space.enough === false ? 'sy-warn' : undefined}>
            <b>{`needs ${setupSize(plan.space.needBytes)} on ${plan.space.drive}`}</b>
            <span className="oc-sub">
              {[plan.space.detail, plan.space.freeBytes === null ? 'couldn’t read the free space' : `${setupSize(plan.space.freeBytes)} free`].filter(Boolean).join(' · ')}
            </span>
          </dd>
        </div>
      ) : null}
      {plan.howLong ? (
        <div className="oc-fact oc-fact-wide">
          <dt>How long</dt>
          <dd><span>{plan.howLong}</span></dd>
        </div>
      ) : null}
      <div className="oc-fact oc-fact-wide">
        <dt>Why this program</dt>
        <dd>
          <b>{e.why}</b>
          {e.needs ? <span className="oc-sub">{e.needs}</span> : null}
        </dd>
      </div>
    </dl>
  );
}

/** What is left for the owner once the press has nothing to do, in a few words each (the steps below say it in full). */
const LEFT_FOR_YOU: Partial<Record<VoiceSetupStep['id'], string>> = {
  module: 'turn Voice talk on in Settings › Modules, then restart Lattice Aspect',
  brain: 'a brain: Codex or Claude Code signed in, or a local model running',
  ears: 'the hearing models',
  engine: 'a speech program that fits this PC',
  program: 'its program',
  model: 'its voice model',
  speaker: 'a voice file or reference recording',
};

/** The header's lead when the press has nothing left to do: what was written, then what is the owner's. */
export function leftForYou(plan: VoiceSetupPlan, pressed?: boolean): string {
  const left = plan.steps.filter((s) => s.state === 'missing' && LEFT_FOR_YOU[s.id]).map((s) => LEFT_FOR_YOU[s.id]!);
  const done = pressed ? 'Set up voice wrote the voice settings.' : 'Everything Set up voice can set is in place.';
  return left.length ? `${done} What is left is yours: ${andList(left)}. Each step marked ! says how.` : `${done} Each step marked ! says what is left.`;
}

/** "a", "a and b", "a, b and c". */
const andList = (names: string[]) => names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names.join('');

/** The brain in a few words, from its step. */
function brainWords(s?: VoiceSetupStep): string {
  if (!s) return '—';
  if (/Codex/.test(s.says)) return 'Codex, your subscription';
  if (/Claude Code/.test(s.says)) return 'Claude Code, your subscription';
  if (/local model|running on this PC/.test(s.says)) return 'A local model on this PC';
  return s.says;
}

const MARK: Record<VoiceSetupStep['state'], string> = { ready: 'in place', set: 'set when you click Set up voice', download: 'downloaded when you click Set up voice', missing: 'needs you' };

/** Each step: in place (a check), what the press does (its number), what it downloads (its size), or what to do. */
function Steps({ plan, p }: { plan: VoiceSetupPlan; p: VoiceSetupCardProps }) {
  let n = 0;
  return (
    <ol className="oc-plan vs-steps" aria-label="What a call needs">
      {plan.steps.map((s) => {
        const numbered = s.state === 'set' || s.state === 'download';
        if (numbered) n += 1;
        return (
          <li key={s.id} className={`vs-step vs-${s.state}${s.state === 'ready' ? ' oc-skip' : ''}`} title={s.path} aria-label={`${s.title}: ${MARK[s.state]}`}>
            <span className="oc-n" aria-hidden>{s.state === 'ready' ? <Check size={11} /> : s.state === 'missing' ? '!' : n}</span>
            <span className="oc-does">
              <b className="vs-step-title">{s.title}</b>
              <span className={s.state === 'ready' ? 'faint' : undefined}>{s.says}</span>
              {s.action === 'open-modules' && p.onOpenModules ? <button type="button" className="ide-link vs-step-act" onClick={p.onOpenModules}><Settings2 size={12} aria-hidden /> Open Settings › Modules</button> : null}
              {s.action === 'open-local-models' && p.onOpenLocalModels ? <button type="button" className="ide-link vs-step-act" onClick={p.onOpenLocalModels}><Cpu size={12} aria-hidden /> Open Local models</button> : null}
            </span>
            {s.bytes ? <span className="oc-size">{setupSize(s.bytes)}</span> : null}
          </li>
        );
      })}
    </ol>
  );
}

function OfferView({ plan, ...p }: VoiceSetupCardProps & { plan: VoiceSetupPlan }) {
  const work = plan.steps.filter((s) => s.state === 'set' || s.state === 'download').length;
  const missing = plan.steps.filter((s) => s.state === 'missing' && s.id !== 'call');
  const lead = plan.state === 'offer'
    ? `One click sets up ${work === 1 ? 'the step' : `the ${work} steps`} numbered below${plan.downloads.length ? ', downloads included' : ''}, from what is on this PC.${missing.length ? ` ${missing.length === 1 ? 'One step needs' : `${missing.length} steps need`} you first or after.` : ''}`
    : leftForYou(plan, p.pressed);
  return (
    <>
      <Head title={plan.state === 'offer' ? 'Set up voice' : p.pressed ? 'The voice settings are written' : 'Set up voice has done its part'} lead={lead} {...(plan.state === 'none' && p.pressed ? { tone: 'ok' as const } : {})} />
      {plan.callsReadyNote ? (
        <div className="vs-calls-ready" role="status">
          <span>{plan.callsReadyNote}</span>
          {p.onStartCall ? <button type="button" className="btn sm" disabled={p.canStart === false} onClick={p.onStartCall}>Start a call</button> : null}
        </div>
      ) : null}
      {plan.foundSummary ? <p className="vs-found" role="status">{plan.foundSummary}</p> : null}
      {plan.card?.stepRequired ? <CardStep card={plan.card} busy={p.busy} onCard={p.onCard} /> : null}
      {plan.card?.stepRequired ? <p className="vs-step-heading" style={{ marginTop: 10 }}>{`Options for ${plan.card.chosen}`}</p> : null}
      {plan.switchNote ? <p className="vs-switch-note" role="status">{plan.switchNote}</p> : null}
      {plan.engine.warning ? (
        <p className="vs-engine-warn" role="note">
          <CircleAlert size={14} aria-hidden />
          <span>{plan.engine.warning}</span>
        </p>
      ) : null}
      {plan.voice ? <VoiceChoiceRow voice={plan.voice} busy={p.busy} onVoice={p.onVoice} /> : null}
      {plan.brain ? <BrainStep brain={plan.brain} busy={p.busy} onBrain={p.onBrain} /> : null}
      {plan.talkModuleNote ? <p className="vs-module-note" role="status">{plan.talkModuleNote}</p> : null}
      <Facts plan={plan} report={p.report} busy={p.busy} onBrowseFolder={p.onBrowseFolder} onChooseFolder={p.onChooseFolder} />
      <DownloadsTable downloads={plan.downloads} />
      {plan.fallbackNote ? (
        <div className="vs-fallback" role="status">
          <p>{plan.fallbackNote}</p>
          {p.onOpenSettings ? <button type="button" className="btn sm" onClick={p.onOpenSettings}><Settings2 size={13} aria-hidden /> Open Voice settings</button> : null}
        </div>
      ) : null}
      <Steps plan={plan} p={p} />
      <div className="oc-acts">
        {plan.state === 'offer' ? (
          <button type="button" className="btn primary oc-go" disabled={!!plan.blocked || !!p.busy} onClick={p.onPress}>{p.busy === 'press' ? 'Setting up…' : plan.downloads.length ? `Set up voice and download ${setupSize(plan.downloadBytes)}` : 'Set up voice'}</button>
        ) : null}
        {plan.engine.other ? <button type="button" className="ide-link" disabled={!!p.busy} onClick={() => p.onEngine?.(plan.engine.other!)}>{`Use ${ENGINE_NAME[plan.engine.other]} instead`}</button> : null}
        <button type="button" className="ide-link" disabled={!!p.busy} onClick={p.onLook}>{p.busy === 'look' ? 'Looking…' : 'Look again'}</button>
      </div>
      {plan.engine.other && plan.engine.otherSays ? <p className="faint tiny">{plan.engine.otherSays}</p> : null}
      {plan.blocked ? <p className="sy-warn tiny" role="status">{plan.blocked}</p>
        : plan.state === 'offer' ? <p className="faint tiny">{plan.downloads.length ? 'Only the downloads above run when you click, and each file is checked to be the one published. Nothing else is downloaded.' : 'Clicking only saves the voice settings above. Nothing is downloaded.'} Nothing starts until you start a call yourself, and every setting stays in Voice settings.</p>
          : <p className="faint tiny">Nothing starts until you start a call yourself, and every setting stays in Voice settings.</p>}
    </>
  );
}

const RUN_MARK: Record<VoiceSetupRunView['steps'][number]['state'], string> = { waiting: 'later', running: 'running', done: 'done', failed: 'failed', stopped: 'stopped' };

/** The press's downloads: each file with its role, chip, mark and progress, then Cancel, or Try again. */
function RunView({ run, plan, ...p }: VoiceSetupCardProps & { run: VoiceSetupRunView; plan: VoiceSetupPlan }) {
  const active = setupRunActive(run);
  return (
    <>
      <Head
        title={active ? 'Downloading for voice' : run.state === 'cancelled' ? 'The download was cancelled' : 'The download stopped'}
        lead={active ? 'One file after another, each checked as it arrives to be the one published. You can close this panel and it carries on.' : run.detail}
        {...(active ? {} : { tone: 'warn' as const })}
      />
      {active && run.deferNotice ? <p className="vs-switch-note" role="status">{run.deferNotice}</p> : null}
      {p.report?.folder ? <p className="faint tiny">Saving to <span className="mono">{p.report.folder}</span></p> : null}
      <ol className="ls-steps oc-run" aria-label="Downloads">
        {run.steps.map((s, i) => (
          <li key={s.id} className={`ls-step ls-${s.state === 'waiting' ? 'later' : s.state}`} aria-label={`${s.name}: ${RUN_MARK[s.state]}`}>
            <span className="ls-mark" aria-hidden>{s.state === 'done' ? <Check size={12} /> : s.state === 'running' ? <span className="ag-spinner sm" /> : i + 1}</span>
            <div className="ls-main">
              <div className="ls-head">
                <b className="ls-title">{s.name}</b>
                {s.role || s.runsOn ? <span className="vs-run-meta">{[s.role, s.runsOn].filter(Boolean).join(' · ')}</span> : null}
                {s.detail ? <span className={`ls-says${s.state === 'failed' ? ' sy-bad' : ''}`}>{s.detail}</span> : null}
              </div>
              {s.state === 'running' && s.progress ? <Progress p={s.progress} /> : null}
            </div>
          </li>
        ))}
      </ol>
      <div className="oc-acts">
        {active ? (
          <button type="button" className="btn" disabled={!!p.busy} onClick={p.onCancel}>{p.busy === 'cancel' ? 'Cancelling…' : 'Cancel'}</button>
        ) : (
          <button type="button" className="btn primary oc-go" disabled={!!p.busy || !!plan.blocked} onClick={p.onPress}>{p.busy === 'press' ? 'Starting…' : 'Try again'}</button>
        )}
      </div>
      {!active && plan.blocked ? <p className="sy-warn tiny">{plan.blocked}</p> : null}
    </>
  );
}

function Progress({ p }: { p: { doneBytes: number; totalBytes: number | null } }) {
  const pct = p.totalBytes ? Math.max(0, Math.min(100, (100 * p.doneBytes) / p.totalBytes)) : null;
  return (
    <div className="oc-progress">
      <div className="sy-bar" role="progressbar" aria-label="Download progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct === null ? undefined : Math.round(pct)}>
        <i style={{ width: `${pct ?? 0}%` }} />
      </div>
      <p className="tiny faint">{`${setupSize(p.doneBytes)}${p.totalBytes ? ` of ${setupSize(p.totalBytes)}` : ''}${pct !== null ? ` · ${pct.toFixed(pct >= 10 ? 0 : 1)} %` : ''}`}</p>
    </div>
  );
}

function ReadyView({ plan, ...p }: VoiceSetupCardProps & { plan: VoiceSetupPlan }) {
  const speech = plan.engine.id ? ENGINE_NAME[plan.engine.id] ?? plan.engine.id : '';
  const onCard = plan.engine.id === 'kokoro' ? '' : plan.card?.chosen ? ` on ${plan.card.chosen}` : '';
  const voiceName = plan.voice?.chosenName ? ` Voice: ${plan.voice.chosenName}.` : '';
  const brain = brainWords(plan.steps.find((s) => s.id === 'brain'));
  return (
    <>
      <Head title="Voice is set up" lead={`Speech: ${speech}${plan.engine.id === 'speechcpp' || plan.engine.id === 'audiocpp' ? ' with Drama 3' : ''}${onCard}.${voiceName} Brain: ${brain}. Everything a call needs is in place.`} tone="ok" />
      <div className="oc-acts">
        {p.onStartCall ? <button type="button" className="btn primary oc-go" disabled={p.canStart === false} onClick={p.onStartCall}>Start a call</button> : null}
        <button type="button" className="ide-link" aria-expanded={!!p.open} onClick={() => p.onOpen?.(!p.open)}>{p.open ? 'Hide voice setup' : 'Change voice setup'}</button>
        <button type="button" className="ide-link" disabled={!!p.busy} onClick={p.onLook}>{p.busy === 'look' ? 'Looking…' : 'Look again'}</button>
      </div>
      {p.open ? (
        <>
          {plan.card?.stepRequired ? <CardStep card={plan.card} busy={p.busy} onCard={p.onCard} /> : null}
          {plan.voice ? <VoiceChoiceRow voice={plan.voice} busy={p.busy} onVoice={p.onVoice} /> : null}
          {plan.brain ? <BrainStep brain={plan.brain} busy={p.busy} onBrain={p.onBrain} /> : null}
          <Steps plan={plan} p={p} />
        </>
      ) : null}
    </>
  );
}

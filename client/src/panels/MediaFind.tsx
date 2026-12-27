import { useState } from 'react';
import { Check, Download, FolderSearch, ShieldAlert } from 'lucide-react';
import { relTime } from '../components/ui';
import { sizeText } from '@shared/local-oneclick';
import { INSTALL_STEPS, STEP_WORDS } from '@shared/local-engines';
import type { InstallsAdded } from '@shared/local-media';
import {
  FIND_WHAT, candidateFacts, candidateName, comfyInstallActive, comfyLicenceText, mainOffer, shortPath,
  type ComfyCandidate, type ComfyInstallPlan, type ComfyInstallView, type FinderReport,
} from '@shared/local-media-find';

/**
 * Find it, or install it (2026-11-23; docs/LOCAL-MEDIA.md, "Find it, or install it"). The owner, looking at Setup's Add a
 * folder form: "need this info. I want the app to scan the system and find it or offer to download it in the future". One
 * card, the same in Creative Studio's and the Advanced Workflow Editor's "no ComfyUI yet" state and at the top of Setup:
 *  - while the look runs: what it is doing, and that it reads folder names only;
 *  - found: the first that can be added and is not a backup copy, in plain words ("ComfyUI 0.42.1 found in F:\…"), with
 *    one button, Use this one (the Add a folder form's own add of that folder); the others in a short list beneath; a quiet
 *    "Install a fresh copy instead";
 *  - nothing found: Download and install ComfyUI, with what it will fetch, where it goes and the room, read before the press;
 *    with no AMD or NVIDIA card, that sentence and no button;
 *  - installing: each step with its mark, the download's progress and Cancel; ended short: the step named, with Try again.
 * Pure drawing: the panel (LocalMedia.tsx) holds the report and the actions, and the tests render it directly.
 */

export interface FindProps {
  finder?: FinderReport;
  /** GET /api/local-media/find failed. */
  error?: string;
  /** The action under way: 'scan', 'use:<root>', 'check', 'install', 'cancel', 'retry'. */
  busy?: string;
  /** The last action's refusal. */
  refusal?: string;
  /** ComfyUI is added already (Setup then shows only what else was found). */
  hasInstalls?: boolean;
  /** "Install a fresh copy instead" is open. */
  fresh?: boolean;
  onFresh?: (open: boolean) => void;
  onLookAgain?: () => void;
  onUse?: (c: ComfyCandidate) => void;
  onInstall?: (tag: string) => void;
  onCancel?: () => void;
  onRetry?: () => void;
  /** Reads what a press will install again (the card, the release, the room). */
  onCheck?: () => void;
  /** Opens Setup on its ComfyUI tab (the Add a folder form, for an install in an unusual place). */
  onSetup?: () => void;
  now?: number;
}

export type FindState = 'reading' | 'scanning' | 'installing' | 'found' | 'download' | 'listed';

/**
 * What the card shows: an install under way or ended short; the look; the main offer; the download card (nothing to offer,
 * or a fresh copy asked for); in Setup with ComfyUI already added, only the list of what else was found.
 */
export function findState(f: FinderReport | undefined, hasInstalls: boolean, fresh: boolean): FindState {
  if (!f) return 'reading';
  const inst = f.install.install;
  if (inst && (comfyInstallActive(inst) || inst.state !== 'done')) return 'installing';
  if (fresh) return 'download';
  if (f.find.state === 'scanning' || (f.find.state === 'never' && !hasInstalls)) return 'scanning';
  if (hasInstalls) return 'listed';
  return mainOffer(f.find) ? 'found' : 'download';
}

function Head({ title, lead, tone, icon }: { title: string; lead?: string; tone?: 'ok' | 'warn'; icon?: 'find' | 'download' }) {
  return (
    <div className="oc-head">
      <span className={`oc-icon${tone ? ` oc-icon-${tone}` : ''}`} aria-hidden>
        {tone === 'ok' ? <Check size={18} /> : tone === 'warn' ? <ShieldAlert size={18} /> : icon === 'download' ? <Download size={18} /> : <FolderSearch size={18} />}
      </span>
      <div className="oc-head-text">
        <h3 className="oc-title">{title}</h3>
        {lead ? <p className="oc-lead">{lead}</p> : null}
      </div>
    </div>
  );
}

/** "running now", "last used 3 days ago" */
/** Why it was found, past its running line (the Used fact's own): "found: a folder named …". */
const foundWhy = (c: ComfyCandidate) => { const w = c.why.find((x) => !x.startsWith('running now')); return w ? `found: ${w}` : 'found running'; };

/** An install that ended short, in a line: where it stopped, that nothing is installed and what was kept (the step says why). */
function endedWords(v: ComfyInstallView, kept: number): string {
  const at = STEP_WORDS[v.step], keep = kept ? ` The ${sizeText(kept)} downloaded is kept: Try again goes on from there.` : '';
  if (v.state === 'failed') return `It stopped at "${at}"; the step below says why. Nothing is installed.${keep}`;
  if (v.state === 'cancelled') return `Cancelled at "${at}". Nothing is installed.${keep}`;
  return v.detail ?? `Stopped at "${at}". Nothing is installed.${keep}`;
}

const usedWords = (c: ComfyCandidate) => (c.running ? `running now${c.pid ? ` (PID ${c.pid})` : ''}` : c.logAt ? `last used ${relTime(c.logAt)}` : 'not used from here yet');

export function FindComfy(p: FindProps) {
  const st = findState(p.finder, !!p.hasInstalls, !!p.fresh);
  const refusal = p.refusal ? <p className="sy-bad tiny oc-refusal" role="alert">{p.refusal}</p> : null;
  if (st === 'reading') return <section className="oc mf" aria-label="Find ComfyUI">{p.error ? <p className="sy-bad" role="alert">What was found could not be read: {p.error}</p> : <Head title="Looking for ComfyUI…" lead={FIND_WHAT} />}</section>;
  const f = p.finder!;
  if (st === 'installing') return <section className="oc mf" aria-label="Install ComfyUI"><InstallRun {...p} v={f.install.install!} />{refusal}</section>;
  if (st === 'scanning') {
    return (
      <section className="oc mf" aria-label="Find ComfyUI" aria-busy="true">
        <Head title="Looking for ComfyUI on this PC…" lead="A ComfyUI running now, Comfy Desktop, and folders named like ComfyUI on your drives and in Documents, Desktop and Downloads. It takes a few seconds." />
        <p className="faint tiny">{FIND_WHAT}</p>
        {refusal}
      </section>
    );
  }
  const offer = mainOffer(f.find);
  const others = f.find.candidates.filter((c) => c !== offer && !c.added);
  // Setup with ComfyUI added draws no offer card, so its list holds every one not added yet
  const notAdded = f.find.candidates.filter((c) => !c.added);
  if (st === 'listed') {
    return (
      <section className="oc mf mf-listed" aria-label="Found on this PC">
        <div className="mf-listed-head">
          <h4>Found on this PC</h4>
          <span className="grow" />
          <LookAgain {...p} />
          <button type="button" className="ide-link" onClick={() => p.onFresh?.(true)}>Install a fresh copy</button>
        </div>
        {f.find.state === 'never' ? <p className="faint tiny">Look again finds other ComfyUI installs on this PC to add.</p> : notAdded.length ? <Others {...p} list={notAdded} /> : <p className="faint tiny">{f.find.candidates.length ? 'Nothing else: every ComfyUI the look found is added below.' : 'The look found no other ComfyUI on this PC.'}</p>}
        <p className="faint tiny">{FIND_WHAT}</p>
        {refusal}
      </section>
    );
  }
  if (st === 'found' && offer) {
    return (
      <section className="oc mf" aria-label="ComfyUI found">
        <Head title={`${candidateName(offer)} found`} lead={`in ${shortPath(offer.root, 80)}`} tone="ok" />
        <dl className="oc-facts">
          <div className="oc-fact">
            <dt>What it is</dt>
            <dd><b>{offer.kind === 'portable' ? 'A portable build' : 'A manual install'}</b><span className="oc-sub">{offer.card ? candidateFacts(offer)[1] : offer.kind === 'manual' && offer.python ? `run by ${shortPath(offer.python, 48)}` : 'its card build is not said'}</span></dd>
          </div>
          <div className="oc-fact">
            <dt>Used</dt>
            <dd><b>{usedWords(offer)}</b><span className="oc-sub" title={offer.why.join('\n')}>{foundWhy(offer)}</span></dd>
          </div>
          <div className="oc-fact oc-fact-wide">
            <dt>Folder</dt>
            <dd><code className="sy-path" title={offer.root}>{offer.root}</code></dd>
          </div>
        </dl>
        <div className="oc-acts">
          <button type="button" className="btn primary oc-go" disabled={!!p.busy} onClick={() => p.onUse?.(offer)}>
            {p.busy === `use:${offer.root}` ? 'Adding…' : 'Use this one'}
          </button>
          <LookAgain {...p} />
          <button type="button" className="ide-link" onClick={() => p.onFresh?.(true)}>Install a fresh copy instead</button>
        </div>
        <p className="faint tiny">Use this one adds it the same way as Add a folder in Setup. It only reads its files and runs nothing. {FIND_WHAT}</p>
        {others.length ? <Others {...p} list={others} title={`Also found (${others.length})`} /> : null}
        {refusal}
      </section>
    );
  }
  // nothing to offer, or a fresh copy asked for: Download and install ComfyUI
  return (
    <section className="oc mf" aria-label="Download and install ComfyUI">
      <DownloadCard {...p} plan={f.install.plan} checking={f.install.checking} unavailable={f.install.unavailable} nothing={!offer && !p.fresh} />
      {refusal}
      {others.length && !p.hasInstalls ? <Others {...p} list={others} title={`Found, not offered first (${others.length})`} /> : null}
    </section>
  );
}

function LookAgain(p: FindProps) {
  return (
    <button type="button" className="ide-link" disabled={!!p.busy} onClick={p.onLookAgain} title="Looks again for ComfyUI on this PC, reading folder names only">
      {p.busy === 'scan' ? 'Looking…' : 'Look again'}
    </button>
  );
}

/** How many of the others are shown before the rest fold behind "Show N more" (the owner's PC listed 19, 2026-11-23). */
export const FOLD_AT = 5;

function Others(p: FindProps & { list: ComfyCandidate[]; title?: string }) {
  const [open, setOpen] = useState(false);
  // backup copies last, whatever order the list came in (the report already puts them there; kept here for the fold)
  const list = [...p.list.filter((c) => !c.backup), ...p.list.filter((c) => c.backup)];
  const folded = list.length > FOLD_AT ? list.length - FOLD_AT : 0;
  const shown = folded && !open ? list.slice(0, FOLD_AT) : list;
  return (
    <div className="mf-others" aria-label={p.title ?? 'Found on this PC'}>
      {p.title ? <h4 className="mf-cap">{p.title}</h4> : null}
      <ul className="mf-list">
        {shown.map((c) => (
          <li key={c.root} className={`mf-cand${c.backup ? ' mf-backup' : ''}`} aria-label={`${candidateName(c)} in ${c.root}`}>
            <div className="mf-cand-main">
              <b>{candidateName(c)}</b>
              <span className="faint"> · {[...candidateFacts(c), ...(c.running ? [] : [usedWords(c)])].join(' · ')}</span>
              <code className="sy-path mf-path" title={c.root}>{c.root}</code>
              {c.whyNot ? <span className="faint tiny">{c.whyNot}</span> : <span className="faint tiny" title={c.why.join('\n')}>{`Found: ${c.why[0]}`}</span>}
            </div>
            {c.usable ? (
              <button type="button" className="btn sm" disabled={!!p.busy} onClick={() => p.onUse?.(c)}>
                {p.busy === `use:${c.root}` ? 'Adding…' : 'Use this one'}
              </button>
            ) : c.kind === 'manual' && !c.sources.includes('desktop') ? (
              <button type="button" className="ide-link" onClick={p.onSetup}>Add it in Setup</button>
            ) : null}
          </li>
        ))}
      </ul>
      {folded ? (
        <button type="button" className="ide-link mf-fold" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Show fewer' : `Show ${folded} more`}
        </button>
      ) : null}
    </div>
  );
}

const fmtDate = (iso?: string) => { const d = iso ? new Date(iso) : undefined; return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }) : '—'; };

function DownloadCard(p: FindProps & { plan: ComfyInstallPlan | null; checking: boolean; unavailable?: string; nothing: boolean }) {
  const { plan } = p;
  const lead = p.nothing ? 'No ComfyUI was found on this PC. One click downloads the portable build for your graphics card from ComfyUI\'s own releases and sets it up here.' : 'A fresh copy of the portable build for your graphics card, from ComfyUI\'s own releases, beside anything already here.';
  const back = p.fresh ? <button type="button" className="ide-link" onClick={() => p.onFresh?.(false)}>Back to what was found</button> : null;
  if (p.unavailable) return <><Head title="Download and install ComfyUI" lead={lead} icon="download" /><p className="sy-warn tiny">{p.unavailable}</p><div className="oc-acts"><LookAgain {...p} />{back}</div></>;
  if (!plan || (p.checking && !plan.tag)) return <><Head title="Download and install ComfyUI" lead={lead} icon="download" /><p className="faint tiny">Reading this PC&apos;s graphics card and ComfyUI&apos;s newest release…</p><div className="oc-acts"><LookAgain {...p} />{back}</div></>;
  if (plan.problem && !plan.tag) {
    return (
      <>
        <Head title={plan.card ? 'Download and install ComfyUI' : 'ComfyUI needs a graphics card'} lead={p.nothing ? 'No ComfyUI was found on this PC.' : undefined} tone="warn" />
        <p className="tiny">{plan.problem}</p>
        <div className="oc-acts"><LookAgain {...p} />{back}{plan.card ? <button type="button" className="ide-link" disabled={!!p.busy} onClick={p.onCheck}>Read it again</button> : null}</div>
      </>
    );
  }
  const room = plan.room, short = room?.enough === false, kept = plan.keptBytes ?? 0, whole = !!plan.asset && kept === plan.asset.bytes;
  return (
    <>
      <Head title="Download and install ComfyUI" lead={lead} icon="download" />
      <dl className="oc-facts">
        <div className="oc-fact">
          <dt>Release</dt>
          <dd><b>{`ComfyUI ${plan.tag}`}</b><span className="oc-sub">{`published ${fmtDate(plan.publishedAt)} on GitHub, ${plan.repo}`}</span></dd>
        </div>
        <div className="oc-fact">
          <dt>For your card</dt>
          <dd><b>{plan.card?.name}</b><span className="oc-sub">{plan.engineName}</span></dd>
        </div>
        <div className="oc-fact">
          <dt>Download</dt>
          <dd>
            <b title={plan.asset ? `${plan.asset.bytes.toLocaleString('en-US')} bytes, as the release lists it` : undefined}>{plan.asset ? sizeText(plan.asset.bytes) : '—'}</b>
            <span className="oc-sub">{whole ? 'already downloaded: it is checked again and used' : kept ? `${sizeText(kept)} of it is already here and is resumed` : plan.asset?.sha256 ? 'checked against GitHub\'s own SHA-256 when it arrives' : 'GitHub gives no SHA-256 for it, so it cannot be verified'}</span>
          </dd>
        </div>
        <div className="oc-fact">
          <dt>Space</dt>
          <dd className={short ? 'sy-warn' : undefined}>
            <b>{room ? `needs about ${sizeText(room.neededBytes)}` : '—'}</b>
            <span className="oc-sub">{room ? `${room.freeBytes === null ? 'free space not read' : `${sizeText(room.freeBytes)} free`} on ${room.drive}` : null}</span>
          </dd>
        </div>
        <div className="oc-fact oc-fact-wide">
          <dt>Goes to</dt>
          <dd><code className="sy-path" title={plan.target}>{plan.folder}</code><span className="oc-sub">{`unpacked as ${plan.target?.split('\\').pop() ?? 'ComfyUI_windows_portable'}, then added like any other install`}</span></dd>
        </div>
      </dl>
      <div className="oc-acts">
        <button type="button" className="btn primary oc-go" disabled={!!p.busy || short || !plan.tag} onClick={() => plan.tag && p.onInstall?.(plan.tag)}>
          {p.busy === 'install' ? 'Starting…' : 'Download and install ComfyUI'}
        </button>
        <LookAgain {...p} />
        {back}
      </div>
      {short ? <p className="sy-warn tiny">{`There is not enough room on ${room!.drive}: free some space there, then Look again.`}</p> : null}
      <p className="faint tiny">Nothing is downloaded until you press it. It comes from ComfyUI&apos;s own releases on GitHub, is unpacked with Windows&apos; own tar, and nothing in it is run until you start ComfyUI.{p.onSetup ? ' ' : ''}{p.onSetup ? <button type="button" className="ide-link" onClick={p.onSetup}>Add a folder yourself</button> : null}</p>
      {plan.licence && plan.repo ? <Licence licence={plan.licence} repo={plan.repo} url={plan.homepage ?? `https://github.com/${plan.repo}`} /> : null}
    </>
  );
}

/** ComfyUI's licence, in the recipes' cards' style (cs-recipe-note: "Published as … on Hugging Face, under the …"). */
function Licence({ licence, repo, url }: { licence: string; repo: string; url: string }) {
  const t = comfyLicenceText(licence);
  return <p className="mf-licence">{t.lead}<a href={url} target="_blank" rel="noreferrer">{repo}</a>{t.tail}</p>;
}

const MARK: Record<ComfyInstallView['steps'][number]['state'], string> = { waiting: 'later', running: 'running', done: 'done', failed: 'failed', stopped: 'stopped' };

function InstallRun(p: FindProps & { v: ComfyInstallView }) {
  const { v } = p, active = comfyInstallActive(v), d = v.download;
  const title = active ? `Installing ComfyUI${v.tag ? ` ${v.tag}` : ''}` : v.state === 'cancelled' ? 'The install was cancelled' : v.state === 'stopped' ? 'The install stopped' : 'The install stopped short';
  return (
    <>
      <Head title={title} lead={active ? `For the ${v.card ?? 'graphics card'}. Each step runs in turn; you can leave this panel and come back.` : endedWords(v, p.finder?.install.plan?.keptBytes ?? 0)} {...(active ? { icon: 'download' as const } : { tone: 'warn' as const })} />
      <ol className="ls-steps oc-run" aria-label="Install steps">
        {INSTALL_STEPS.map((id, i) => {
          const s = v.steps.find((x) => x.step === id) ?? { step: id, state: 'waiting' as const };
          return (
            <li key={id} className={`ls-step ls-${s.state === 'waiting' ? 'later' : s.state}${v.step === id ? ' ls-current' : ''}`} aria-label={`Step ${i + 1}: ${STEP_WORDS[id]}, ${MARK[s.state]}`}>
              <span className="ls-mark" aria-hidden>{s.state === 'done' ? <Check size={12} /> : s.state === 'running' ? <span className="ag-spinner sm" /> : i + 1}</span>
              <div className="ls-main">
                <div className="ls-head">
                  <b className="ls-title">{STEP_WORDS[id]}</b>
                  {s.detail ? <span className={`ls-says${s.state === 'failed' ? ' sy-bad' : ''}`}>{s.detail}</span> : null}
                </div>
                {s.state === 'running' && id === 'download' && d ? <Bytes done={d.receivedBytes} total={d.totalBytes ?? v.asset?.bytes ?? null} rate={d.bytesPerSecond} /> : null}
              </div>
            </li>
          );
        })}
      </ol>
      <div className="oc-acts">
        {active ? (
          <button type="button" className="btn" disabled={!!p.busy} onClick={p.onCancel}>{p.busy === 'cancel' ? 'Cancelling…' : 'Cancel'}</button>
        ) : (
          <>
            <button type="button" className="btn primary oc-go" disabled={!!p.busy} onClick={p.onRetry}>{p.busy === 'retry' ? 'Trying again…' : 'Try again'}</button>
            <LookAgain {...p} />
          </>
        )}
      </div>
      <p className="faint tiny">{v.verified === true ? 'The download was verified against GitHub\'s SHA-256.' : v.verified === false ? 'The download did not match GitHub\'s SHA-256, so nothing of it was kept.' : active ? 'A cancel keeps what was downloaded; Try again goes on from there.' : 'What was downloaded is kept; Try again goes on from there.'}</p>
    </>
  );
}

function Bytes({ done, total, rate }: { done: number; total: number | null; rate: number | null }) {
  const pct = total ? Math.max(0, Math.min(100, (100 * done) / total)) : null;
  return (
    <div className="oc-progress">
      <div className="sy-bar" role="progressbar" aria-label="Download progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct === null ? undefined : Math.round(pct)}>
        <i style={{ width: `${pct ?? 0}%` }} />
      </div>
      <p className="tiny faint">{`${sizeText(done)}${total ? ` of ${sizeText(total)}` : ''}${pct !== null ? ` · ${pct.toFixed(pct >= 10 ? 0 : 1)} %` : ''}${rate ? ` · ${sizeText(rate)}/s` : ''}`}</p>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ the line after

/**
 * The confirmation line (2026-11-23, after the owner's first real install): once an install ends, or Use this one adds one,
 * ComfyUI is known and the card above is no longer drawn, so the mode says in one calm line what was installed or added,
 * where, and that nothing was run. It stays through the reads that follow, until the mode's one press (Create, Start
 * ComfyUI and open the editor), Dismiss, or leaving the panel; a later visit does not bring it back. A pure step, so the
 * tests drive it the way the panel does (the repository has no DOM in its tests).
 */
export interface NoticeState { text?: string; installing: boolean }
export type NoticeEvent =
  | { kind: 'finder'; install: ComfyInstallView | null | undefined }
  | { kind: 'added'; added: InstallsAdded; root: string }
  | { kind: 'press' }
  | { kind: 'dismiss' }
  | { kind: 'leave' };
export const NOTICE_START: NoticeState = { installing: false };

/** The service's own sentence for an install that ended ("ComfyUI 0.46.0 is installed in …. Nothing was run."). */
export const installedNotice = (v: ComfyInstallView): string => v.detail ?? `ComfyUI${v.tag ? ` ${v.tag}` : ''} is installed${v.dir ? ` in ${v.dir}` : ''}. Nothing was run.`;
/** Use this one: what was added and where, read from the add's own answer. */
export const addedNotice = (r: InstallsAdded, root: string): string => {
  const i = r.added[0]?.install;
  return `ComfyUI${i?.version ? ` ${i.version}` : ''} is added from ${i?.root ?? root}. Its files were read; nothing was run.`;
};

export function noticeStep(s: NoticeState, e: NoticeEvent): NoticeState {
  if (e.kind === 'finder') {
    const now = comfyInstallActive(e.install);
    // only the read that sees the install end sets it: later reads (the same done install) leave the line as it is
    if (s.installing && !now && e.install?.state === 'done') return { text: installedNotice(e.install), installing: false };
    return now === s.installing ? s : { ...s, installing: now };
  }
  if (e.kind === 'added') return { ...s, text: addedNotice(e.added, e.root) };
  return s.text === undefined ? s : { installing: s.installing };
}

export function FindNotice({ text, onDismiss }: { text: string; onDismiss?: () => void }) {
  return (
    <div className="mf-notice" role="status">
      <Check size={14} className="mf-notice-mark" aria-hidden />
      <p className="mf-notice-text">{text}</p>
      <button type="button" className="ide-link" onClick={onDismiss}>Dismiss</button>
    </div>
  );
}

/** Whether the card wants the plan read now (it draws the download card and has none, and none is being read). */
export const wantsCheck = (f: FinderReport | undefined, hasInstalls: boolean, fresh: boolean): boolean => !!f && findState(f, hasInstalls, fresh) === 'download' && !f.install.plan && !f.install.checking && !f.install.unavailable;


import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, CircleDashed, CircleX, FileText, FolderTree, GitCompareArrows, Globe, ListChecks, Loader, MessageCircleQuestion, PanelRightOpen, PencilLine, Plug, Search, Sparkle, Terminal, Wrench } from 'lucide-react';
import type { ExecutionState } from '@shared/unified';
import { AgentPortrait } from '../components/AgentOrb';
import { LayerPortal } from '../components/ui';
import { ReplyMarkdown } from '../components/ReplyMarkdown';
import { placeTip, type TipPlace } from '../ui/tooltip';
import { dock } from '../workspaces/dock';
import { useCrew } from '../workspaces/crew';
import { rosterSlots } from '../workspaces/identity';
import { useManagedStatus } from '../workspaces/ideQueries';
import { elapsedLabel, rowParts, runWords, runningPhrase, spanOf, stepLabel, type Step, type StepRun } from './steps';
import { runFiles, type FileChip, type WorkKind } from './work';
import { lineCounts } from '../panels/changes-work';
// the look is turn.css, imported with the conversation that draws these (ManagedConversation.tsx)

/**
 * An agent's turn in the managed conversation (2026-11-30, the owner’s concept image; reworked 2026-12-01 after Beautiful UI's
 * harness, his "Yes"): a head with the agent's mark, name, model and role and, on the newest turn, its state; each run of
 * its work as one quiet fold line ("4 tool calls, 2 messages") over sentence rows, each with a target chip, that open to
 * show what the call did; file chips under the run whose diff previews on hover; and the composer as one card. The anatomy
 * and the motion (the fold and each row opening by their grid rows, rows arriving with a short stagger, a row's icon
 * turning into a chevron on hover, a shimmer across the live line, file chips with a diff popover, a send key that presses
 * in) are adapted from Beautiful UI's ToolChips, ThinkingState and ChatComposer primitives and its harness (MIT, Copyright
 * (c) 2026 Shane Levine; THIRD_PARTY_NOTICES.md). What changed: everything is driven by the real transcript (steps.ts,
 * work.ts), never a timer or scripted content, and nothing is shown that the record does not hold; the look is the theme's
 * (turn.css), not its stylesheet, colours, Tailwind classes or icons. Display only: nothing here sends or starts; a file
 * chip opens the conversation's Changes inspector, as the workbench does.
 */

const KIND_ICON: Record<WorkKind, ReactNode> = {
  read: <FileText size={13} aria-hidden />, edit: <PencilLine size={13} aria-hidden />, command: <Terminal size={13} aria-hidden />, search: <Search size={13} aria-hidden />,
  list: <FolderTree size={13} aria-hidden />, fetch: <Globe size={13} aria-hidden />, think: <Sparkle size={13} aria-hidden />, question: <MessageCircleQuestion size={13} aria-hidden />, plan: <ListChecks size={13} aria-hidden />, mcp: <Plug size={13} aria-hidden />, other: <Wrench size={13} aria-hidden />,
};

/** The time a run's calls have taken while it is live: ticking from its first event (only this element renders again).
 * Nothing when there is no time to say. */
function Elapsed({ from }: { from?: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const tick = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(tick);
  }, []);
  const label = elapsedLabel(spanOf(from, now), true);
  return label ? <span className="tp-time">{label}</span> : null;
}

/** Whether two steps would draw the same (a run's rows are made again whenever the journal grows). */
const sameStep = (s: Step, t: Step) => {
  if (s === t) return true;
  if (s.id !== t.id || s.name !== t.name || s.arg !== t.arg || s.done !== t.done || s.failed !== t.failed || s.via !== t.via || s.plan !== t.plan || s.type !== t.type || s.hint !== t.hint) return false;
  const a = s.work ?? {}, b = t.work ?? {};
  return a.where === b.where && a.result === b.result && a.matches === b.matches && a.readText === b.readText && a.readLines === b.readLines && a.skill === b.skill && a.runtime === b.runtime
    && (a.edits ?? []).every((f, i) => f.fromProject === b.edits?.[i]?.fromProject && f.skipped === b.edits?.[i]?.skipped)
    && a.desc === b.desc && a.target === b.target && a.written === b.written && a.output === b.output && a.exit === b.exit && a.thought === b.thought && a.range === b.range && a.action === b.action && a.changeEvent === b.changeEvent && a.planSteps === b.planSteps && a.planList === b.planList && a.planTask === b.planTask
    && a.startedAt === b.startedAt && a.endedAt === b.endedAt && (a.args ?? []).join('\n') === (b.args ?? []).join('\n')
    && a.mcp?.label === b.mcp?.label && a.targetPath === b.targetPath && a.readSize === b.readSize && a.outputCut === b.outputCut && a.bad === b.bad && a.plain === b.plain
    && (a.edits?.length ?? 0) === (b.edits?.length ?? 0) && (a.edits ?? []).every((f, i) => { const g = b.edits![i]!; return f.path === g.path && f.added === g.added && f.removed === g.removed && f.lines.length === g.lines.length && f.cut === g.cut && f.op === g.op; });
};
const sameRun = (a: StepRun, b: StepRun) => (a.steps === b.steps || a.steps.length === b.steps.length && a.steps.every((s, i) => sameStep(s, b.steps[i]!)))
  && (a.notes ?? []).length === (b.notes ?? []).length && (a.notes ?? []).every((n, i) => n.key === b.notes![i]!.key && n.text === b.notes![i]!.text && n.at === b.notes![i]!.at);

const stepState = (s: Step, running: boolean) => (s.done ? (s.failed ? 'err' : 'ok') : running ? 'run' : 'none');
const STATE_WORDS = { ok: 'Succeeded', err: 'Failed', run: 'Running', none: 'No result recorded' } as const;

/**
 * One call as a sentence row (work.ts rowFacts): an icon for its kind (the spinner while it runs, the danger mark when it
 * failed), its label and its target chip. When the record holds more than the row says (work.ts rowDetail) the row is a
 * button that opens it behind a thin rule, its icon turning into a chevron on hover and while open; otherwise it is plain.
 */
const WorkRow = memo(function WorkRow({ step, running, delay }: { step: Step; running: boolean; delay?: number }) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const { facts, detail } = rowParts(step);
  const st = stepState(step, running);
  const icon = st === 'run' ? <Loader size={13} className="tp-spin" aria-hidden /> : st === 'err' ? <CircleX size={13} className="tp-bad" aria-hidden /> : st === 'none' ? <CircleDashed size={13} className="tp-none" aria-hidden /> : KIND_ICON[facts.kind];
  const title = `${facts.label}${facts.chip ? `: ${facts.chip.title}` : ''}${facts.meta ? ` · ${facts.meta}` : ''}\n${STATE_WORDS[st]}`;
  const inner = <>
    <span className="fr-step-st tp-ico" aria-label={st === 'ok' ? 'succeeded' : st === 'err' ? 'failed' : st === 'run' ? 'running' : 'no result recorded'}>
      <span className="tp-ico-kind">{icon}</span>
      {detail ? <ChevronRight size={12} className="tp-ico-chev" aria-hidden /> : null}
    </span>
    <b className="tp-label">{facts.label}</b>
    {facts.chip ? <span className={`fr-step-arg tp-target${facts.chip.mono ? ' is-mono' : ''}`} title={facts.chip.title}>{facts.chip.text}</span> : null}
    {facts.meta ? <span className="tp-meta">{facts.meta}</span> : null}
  </>;
  const style = delay !== undefined ? ({ '--tp-i': Math.min(delay, 8) } as CSSProperties) : undefined;
  return (
    <div role="listitem" className={`fr-step tp-call st-${st} k-${facts.kind}${detail ? ' can-open' : ''}${open && detail ? ' is-open' : ''}`} style={style}>
      {detail
        ? <button type="button" className="tp-call-head" aria-expanded={open} aria-controls={bodyId} title={`${title}\n${open ? 'Hide' : 'Show'} what it did`} onClick={() => setOpen(!open)}>{inner}</button>
        : <div className="tp-call-head" title={title}>{inner}</div>}
      {detail ? (
        <div className="tp-call-body" id={bodyId} inert={!open}>
          <div className="tp-clip">
            <div className={`tp-detail${detail.mono ? ' is-mono' : ''}`}>
              {detail.md ? <ReplyMarkdown text={detail.md} className="tp-md" /> : null}
              {detail.lines.map((l, i) => <div key={i} className={`tp-dl t-${l.t}`}>{l.t === 'add' || l.t === 'del' ? <span className="tp-dl-sign" aria-label={l.t === 'add' ? 'added' : 'removed'}>{l.t === 'add' ? '+' : '−'}</span> : null}<span className="tp-dl-text">{l.s || ' '}</span></div>)}
              {detail.more ? <div className="tp-dl t-more">{detail.more} more line{detail.more === 1 ? '' : 's'}</div> : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}, (a, b) => a.running === b.running && a.delay === b.delay && sameStep(a.step, b.step));

const FILES_SHOWN = 3, PREVIEW_LINES = 14, PREVIEW_W = 300;

/** A file's counts as the chip shows them, by the one rule for every place (work.ts sumChanges for the sums,
 * changes-work.ts lineCounts for the drawing): only the figures the record supports, a zero side left out. */
function Counts({ f }: { f: Pick<FileChip, 'added' | 'removed'> }) {
  const c = lineCounts(f.added, f.removed);
  return <>{c.add !== undefined ? <span className="tp-add">+{c.add}</span> : null}{c.del !== undefined ? <span className="tp-del">−{c.del}</span> : null}</>;
}
/** "across 3 edits": the counts are the sum of the run's edits to the file, not its net change. */
const acrossWords = (n: number) => (n > 1 ? `across ${n} edits` : '');

/**
 * The files a run changed as chips under it (work.ts runFiles): name and counts, at most three and then "+N more", which
 * shows the rest. Hovering or focusing a chip previews that file's diff from the run in a small popover placed above or
 * below it inside the window (ui/tooltip.ts placeTip), which never takes the pointer or the focus and goes on leave, blur,
 * scroll or Escape; clicking it opens the conversation's Changes inspector on that call's change record when there is one.
 */
export function FileChips({ files, sessionId, onReview }: { files: FileChip[]; sessionId?: string; onReview?: (path: string) => boolean }) {
  const [all, setAll] = useState(false);
  const [preview, setPreview] = useState<{ path: string; place: TipPlace } | null>(null);
  const tipId = useId();
  useEffect(() => {
    if (!preview) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setPreview(null); };
    const gone = () => setPreview(null);
    window.addEventListener('keydown', key);
    window.addEventListener('scroll', gone, true);
    return () => { window.removeEventListener('keydown', key); window.removeEventListener('scroll', gone, true); };
  }, [preview]);
  if (!files.length) return null;
  const shown = all ? files : files.slice(0, FILES_SHOWN), hidden = files.length - shown.length;
  const show = (f: FileChip) => (e: { currentTarget: HTMLElement }) => {
    if (!f.lines.length) return;
    const r = e.currentTarget.getBoundingClientRect(), view = e.currentTarget.ownerDocument.defaultView;
    const height = 34 + Math.min(f.lines.length, PREVIEW_LINES) * 19 + (f.lines.length > PREVIEW_LINES || f.cut ? 22 : 0);
    setPreview({ path: f.path, place: placeTip({ left: r.left, top: r.top, width: r.width, height: r.height }, { width: PREVIEW_W, height }, { width: view?.innerWidth ?? 1280, height: view?.innerHeight ?? 800 }) });
  };
  const hide = (f: FileChip) => () => setPreview((p) => (p?.path === f.path ? null : p));
  const open = preview ? files.find((f) => f.path === preview.path) : undefined;
  return (
    <div className="tp-files">
      {shown.map((f, i) => (
        <button key={f.path} type="button" className="tp-file" style={{ '--tp-i': Math.min(i, 8) } as CSSProperties} data-ui-tip="off"
          aria-label={`${f.path}${lineCounts(f.added, f.removed).words ? `, ${lineCounts(f.added, f.removed).words}` : ''}${acrossWords(f.edits) ? ` ${acrossWords(f.edits)}` : ''}: open the agent's changes`} aria-describedby={preview?.path === f.path ? tipId : undefined}
          onMouseEnter={show(f)} onMouseLeave={hide(f)} onFocus={show(f)} onBlur={hide(f)}
          onClick={() => { setPreview(null); if (onReview?.(f.path)) return; if (sessionId) dock.open('managed-changes', { sessionId, ...(f.event ? { eventId: f.event } : {}) }); }}>
          <span className="tp-file-name">{f.name}</span><Counts f={f} />
        </button>
      ))}
      {hidden > 0 ? <button type="button" className="tp-file-more" aria-expanded={false} onClick={() => setAll(true)}>+{hidden} more</button> : files.length > FILES_SHOWN ? <button type="button" className="tp-file-more" aria-expanded onClick={() => setAll(false)}>Fewer</button> : null}
      {open && preview ? (
        <LayerPortal>
          <div className="tp-diff-pop" id={tipId} role="tooltip" data-side={preview.place.side} style={{ left: preview.place.left, top: preview.place.top, width: PREVIEW_W }}>
            <div className="tp-diff-head"><span className="tp-diff-path">{open.path}</span><span className="tp-diff-counts"><Counts f={open} />{acrossWords(open.edits) ? <span className="tp-diff-across">{acrossWords(open.edits)}</span> : null}</span></div>
            <div className="tp-diff-lines">
              {open.lines.slice(0, PREVIEW_LINES).map((l, i) => <div key={i} className={`tp-dl t-${l.t}`}><span className="tp-dl-sign">{l.t === 'add' ? '+' : l.t === 'del' ? '−' : ' '}</span><span className="tp-dl-text">{l.s || ' '}</span></div>)}
              {open.lines.length > PREVIEW_LINES ? <div className="tp-dl t-more">{open.lines.length - PREVIEW_LINES} more lines</div> : open.cut ? <div className="tp-dl t-more">The record keeps only part of this change</div> : null}
            </div>
          </div>
        </LayerPortal>
      ) : null}
    </div>
  );
}

const Note = ({ text }: { text: string }) => <div role="listitem" className="tp-msg"><ReplyMarkdown text={text} className="tp-msg-text" /></div>;

/**
 * A run of the agent's work as one fold (steps.ts, work.ts). running: it is the conversation's newest run and its turn is
 * still going. The fold line: a chevron and, while live, a plain phrase for the call in flight with the shimmer and the time
 * it has taken; settled, "N tool calls" (", M messages" when the run holds the agent's notes between its calls) and how many
 * failed. Open while it runs; when it settles it closes unless a call failed, and once the person opens or closes it their
 * choice holds. Its rows, with the agent's notes between them in their place; under them the files it changed, shown also
 * while folded. sessionId: whose Changes
 * inspector a file chip opens. pointer: when the conversation's side panel opened by itself for this run's work (slice 3,
 * agents/side-context.ts), one quiet line under the fold line that says where the work went ("Plan in the side panel · 3
 * steps"); pressing it opens the panel at that section (onPointer). changes: on the newest run that changed files, when the
 * conversation's tabs can show those changes (slice 4, agents/side-context.ts ChangesWork), the quiet line "4 files changed
 * · Review" beside it, which opens the work view (or, narrower, the Changes inspector) through onChanges; a file chip then
 * opens it at that file's row, and does what it did before when onChanges opens nothing.
 */
export const StepCard = memo(function StepCard({ run, running, sessionId, pointer, onPointer, changes, onChanges }: { run: StepRun; running: boolean; sessionId?: string; pointer?: string; onPointer?: () => void; changes?: string; onChanges?: (file?: string) => boolean }) {
  const bodyId = useId();
  const failed = run.steps.filter((s) => s.failed).length;
  const [manual, setManual] = useState<boolean>();
  const open = manual ?? (running || failed > 0);
  // the rows there when the fold opens arrive one after another; a row that comes later arrives by itself
  const wasOpen = useRef(open), stagger = useRef(0), ranHere = useRef(running);
  if (open && !wasOpen.current) stagger.current = run.steps.length;
  wasOpen.current = open;
  if (running) ranHere.current = true;
  const now = running ? [...run.steps].reverse().find((s) => !s.done) : undefined;
  const n = run.steps.length;
  const title = running ? runningPhrase(now) : runWords(run);
  const nowFull = now ? `${stepLabel(now.name, now.via, now.plan)}${now.arg ? `: ${now.arg}` : ''}` : undefined;
  const files = useMemo(() => runFiles(run.steps), [run.steps]);
  const notes = run.notes ?? [];
  const items: ReactNode[] = [];
  run.steps.forEach((s, i) => {
    for (const note of notes) if (note.at === i) items.push(<Note key={note.key} text={note.text} />);
    items.push(<WorkRow key={s.id} step={s} running={running} delay={i < stagger.current ? i : undefined} />);
  });
  for (const note of notes) if (note.at >= n) items.push(<Note key={note.key} text={note.text} />);
  return (
    <div className="tp-steps tp-work">
      <div className={`fr-steps tp-fold${open ? ' is-open' : ''}${running ? ' is-running' : ''}`}>
        <button type="button" className="tp-fold-head" aria-expanded={open} aria-controls={bodyId} onClick={() => setManual(!open)} title={`${nowFull ? `${nowFull}\n` : ''}${open ? 'Hide' : 'Show'} the ${n} call${n === 1 ? '' : 's'}`}>
          <ChevronDown size={12} className="tp-chev" aria-hidden />
          <span className={`tp-fold-title${running ? ' tp-shimmer' : ranHere.current ? ' tp-settled' : ''}`}>
            {title}{!running && failed ? <span className="tp-failed"> · {failed} failed</span> : null}
          </span>
          {running ? <Elapsed from={run.startedAt} /> : null}
        </button>
        <div className="tp-fold-body" id={bodyId} inert={!open}>
          <div className="tp-clip">
            <div className="tp-rows" role="list" aria-label={`${n} tool call${n === 1 ? '' : 's'}`}>{items}</div>
          </div>
        </div>
      </div>
      {pointer ? <button type="button" className="tp-side-ptr" onClick={onPointer} title="Show it in the side panel"><PanelRightOpen size={12} aria-hidden /><span>{pointer}</span></button> : null}
      {changes && onChanges ? <button type="button" className="tp-side-ptr tp-changes-ptr" onClick={() => onChanges()} title="Review the changes: the rows to tick, with each file's diff"><GitCompareArrows size={12} aria-hidden /><span>{changes}</span></button> : null}
      {files.length ? <FileChips files={files} sessionId={sessionId} onReview={onChanges} /> : null}
    </div>
  );
}, (a, b) => a.running === b.running && a.sessionId === b.sessionId && a.pointer === b.pointer && a.changes === b.changes && a.onChanges === b.onChanges && a.run.startedAt === b.run.startedAt && a.run.endedAt === b.run.endedAt && sameRun(a.run, b.run));

/**
 * The floating composer's height (2026-12-01, Beautiful UI's harness pads its thread by it): measured as it changes, so the
 * thread keeps that much room under its last row. 0 until measured.
 */
export function useMeasuredHeight<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [el, setEl] = useState<T | null>(null);
  const [h, setH] = useState(0);
  useLayoutEffect(() => {
    if (!el) return;
    const measure = () => setH(el.offsetHeight);
    measure();
    const view = el.ownerDocument.defaultView;
    if (!view || typeof view.ResizeObserver === 'undefined') return;
    const ro = new view.ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [setEl, h];
}

/** The head's state on the newest turn: in a turn, or waiting for the person; nothing once the turn is over. */
export function turnPill(execution: ExecutionState): { word: string; tone: 'ok' | 'warn' | 'quiet' } | undefined {
  if (execution === 'starting' || execution === 'running') return { word: 'Working', tone: 'ok' };
  if (execution === 'awaiting-approval' || execution === 'awaiting-input') return { word: 'Waiting for you', tone: 'warn' };
  if (execution === 'interrupt-requested') return { word: 'Stopping', tone: 'quiet' };
  return undefined;
}

/**
 * Who answers, once at the start of each of its turns: its mark (its identity hue is on the mark only), its name, a quiet
 * line with its role in a team, the turn's time (its first row's, quiet, at the right) and on the newest turn its state.
 */
export const AgentHead = memo(function AgentHead({ slot, name, sub, title, pill, time, at }: { slot: number | undefined; name: string; sub: string; title: string; pill?: { word: string; tone: 'ok' | 'warn' | 'quiet' }; time?: string; at?: string }) {
  return (
    <div className="tp-agent" title={title}>
      <span className="tp-avatar" aria-hidden><AgentPortrait slot={slot} size={22} /></span>
      <span className="tp-who">
        <b className="tp-name">{name}</b>
        {sub ? <span className="tp-sub">{sub}</span> : null}
      </span>
      {time ? <time className="tp-head-time" dateTime={at}>{time}</time> : null}
      {pill ? <span className={`tp-pill t-${pill.tone}`} role="status"><i className="tp-dot" aria-hidden />{pill.word}</span> : null}
    </div>
  );
}, (a, b) => a.slot === b.slot && a.name === b.name && a.sub === b.sub && a.title === b.title && a.time === b.time && a.at === b.at && a.pill?.word === b.pill?.word && a.pill?.tone === b.pill?.tone);

const ROLE: Record<string, string> = { review: 'Review role', edit: 'Edit role', test: 'Test role', coordinate: 'Coordinate role' };

/**
 * This conversation's agent as the workspace's crew knows it (crew.ts, the same source as the agent strip): its identity
 * slot and, for a teammate, its @handle and team role. An agent the crew does not show takes its roster slot
 * (workspaces/identity.ts rosterSlots), as the crew would give it. role: the teammate's role, else the conversation's
 * working role when its configuration names one.
 */
export function useTurnIdentity(id: string, configRole: string | undefined, visible: boolean): { slot?: number; role?: string; handle?: string } {
  const crew = useCrew(visible);
  const { data: status } = useManagedStatus(visible);
  return useMemo(() => {
    const m = crew.members.find((x) => x.sessionId === id);
    const working = configRole ? ROLE[configRole] : undefined;
    if (m) return { slot: m.slot, ...(m.kind === 'teammate' ? { role: m.role || working, handle: m.name } : { role: working }) };
    const r = rosterSlots(status?.sessions ?? [], crew.projectId).find((x) => x.session.id === id);
    return { slot: r?.slot, role: working };
  }, [crew.members, crew.projectId, status, id, configRole]);
}

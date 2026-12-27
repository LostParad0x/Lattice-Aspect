import { useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ArrowUpRight, Check, ChevronDown, FileText, PencilLine } from 'lucide-react';
import type { AgentPlan } from '@shared/plan';
import { relTime } from '../components/ui';
import { StepRing } from '../ui/StepRing';
import { ValuePill } from '../ui/ValuePill';
import { dock } from '../workspaces/dock';
import { useLiveProjects } from '../workspaces/hooks';
import { fileOf } from './ActivityPanel';
import type { ActivityEvent } from '@shared/activity';
import { planCapsules, planCount, sourceCard, type Capsule, type Source } from './side-work';
import { lineCounts } from './changes-work';
import './side-panel.css';

/**
 * Tasks as capsules and sources as cards (2026-12-01, slice 3 of the agent-work experience; adapted from Beautiful UI's
 * TaskRows and ContextCards, MIT, Copyright (c) 2026 Shane Levine, THIRD_PARTY_NOTICES.md), drawn alike in the
 * conversation's side panel and in its Tasks and Sources tabs. Every mark, word and figure is the record's (side-work.ts):
 * a plan step holds its text and one of three states, a source its path and how often it was read and changed, so a
 * capsule has no figure and opens only to its own text when that text is cut, and a card has no excerpt or size. The look
 * is side-panel.css on the theme's names. Display only: a source chip opens the file in the Editor, as the tab did.
 */

/** The width of an element, kept as it changes; 0 until it is measured. */
export function useWidth<T extends HTMLElement>(): [(el: T | null) => void, T | null, number] {
  const [el, setEl] = useState<T | null>(null), [w, setW] = useState(0);
  useLayoutEffect(() => {
    if (!el) return undefined;
    const measure = () => setW(el.clientWidth);
    measure();
    const view = el.ownerDocument.defaultView;
    if (!view || typeof view.ResizeObserver === 'undefined') return undefined;
    const ro = new view.ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [setEl, el, w];
}

/** A capsule's mark: the check disc when done, the step's number in the ring while it runs (live) or waits. */
function Mark({ c }: { c: Capsule }) {
  if (c.mark === 'done') return <span className="sp-disc t-ok"><Check size={12} strokeWidth={3} aria-hidden /></span>;
  return <StepRing n={c.n} state={c.mark === 'live' ? 'current' : 'todo'} className="sp-ring" />;
}

/**
 * One step as a capsule: its mark, its text at medium weight with an ellipsis (the whole text in its title), its state as a
 * tinted pill in the app's words. The record holds nothing more than the text, so the capsule opens (its chevron turning,
 * its corner easing) only when the text is cut, to show it whole. Keeps the Tasks tab's .fr-plan-step classes.
 */
function CapsuleRow({ c, status, i }: { c: Capsule; status: string; i: number }) {
  const [open, setOpen] = useState(false), [cut, setCut] = useState(false);
  const text = useRef<HTMLSpanElement>(null);
  const bodyId = useId();
  useLayoutEffect(() => {
    const el = text.current;
    if (!el) return undefined;
    const measure = () => setCut(el.scrollWidth > el.clientWidth + 1);
    measure();
    const view = el.ownerDocument.defaultView;
    if (!view || typeof view.ResizeObserver === 'undefined') return undefined;
    const ro = new view.ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [c.text]);
  const can = cut || open;
  const head = <>
    <span className="fr-plan-mark sp-cap-mark" role="img" aria-label={c.word}><Mark c={c} /></span>
    <span className="sp-cap-text" ref={text} title={c.text}>{c.text}</span>
    <ValuePill tone={c.tone} className="sp-pill">{c.word}</ValuePill>
    {can ? <ChevronDown size={14} className="sp-cap-chev" aria-hidden /> : null}
  </>;
  return (
    <li className={`fr-plan-step s-${status} sp-cap m-${c.mark}${open ? ' is-open' : ''}`} style={{ '--sp-i': Math.min(i, 8) } as CSSProperties}>
      {can
        ? <button type="button" className="sp-cap-head" aria-expanded={open} aria-controls={bodyId} title={`${c.text}\n${c.word}`} onClick={() => setOpen(!open)}>{head}</button>
        : <div className="sp-cap-head">{head}</div>}
      {can ? (
        <div className="sp-cap-body" id={bodyId} inert={!open}>
          <div className="sp-clip"><p className="sp-cap-full">{c.text}</p></div>
        </div>
      ) : null}
    </li>
  );
}

/** An agent's steps as it last wrote them: the count line ("1 of 3 done", and how old it is), then one capsule each. */
export function PlanCapsules({ plan }: { plan: AgentPlan }) {
  const caps = useMemo(() => planCapsules(plan), [plan]);
  return (
    <div className="fr-plan sp-plan">
      <div className="fr-plan-head sp-count"><span>{planCount(plan)}</span>{plan.at ? <span>updated {relTime(plan.at)}</span> : null}</div>
      <ol className="fr-plan-steps sp-caps">
        {caps.map((c, i) => <CapsuleRow key={c.key} c={c} status={plan.steps[i]!.status} i={i} />)}
      </ol>
    </div>
  );
}

/**
 * The files as cards: a count line, then each file's name as the title with a glyph (a pencil when changed), how often it
 * was read and changed as the quiet figure (and the lines added and removed when every change recorded them), its folder,
 * and a source chip with a type badge and the name that opens it in the Editor. A file outside a project folder cannot be
 * opened here: its chip is disabled and says so. In the side panel the section's own heading carries the name and the
 * count, so the count line is left out there (heading false): one heading with its count, never two.
 */
export function SourceCards({ sources, heading = true }: { sources: Source[]; heading?: boolean }) {
  const projects = useLiveProjects();
  const roots = useMemo(() => new Map(projects.filter((p) => p.rootPath).map((p) => [p.id, p.rootPath!])), [projects]);
  return (
    <div className="sp-sources">
      {heading ? (
        <div className="sp-count-line" aria-label={`${sources.length} source${sources.length === 1 ? '' : 's'}`}>
          <b>Sources</b><span className="fr-count">{sources.length}</span>
        </div>
      ) : null}
      <ul className="sp-cards" role="list">
        {sources.map((s, i) => {
          const card = sourceCard(s);
          // its project file: by the Live Activity event it came from, or by its path and project (a transcript's source)
          const file = fileOf(s.event ?? ({ target: { kind: 'file', path: s.path, projectId: s.projectId } } as unknown as ActivityEvent), roots);
          // a zero side is left out, as in the chips and the work view (changes-work.ts lineCounts)
          const counts = card.lines ? lineCounts(card.lines.add, card.lines.del) : undefined;
          return (
            <li key={s.key} className={`sp-card${card.changed ? ' is-changed' : ''}`} style={{ '--sp-i': Math.min(i, 8) } as CSSProperties}>
              <div className="sp-card-bar">
                <span className="sp-card-title">{card.changed ? <PencilLine size={12} aria-hidden /> : <FileText size={12} aria-hidden />}<span>{card.title}</span></span>
                <span className="sp-card-fig" title={card.what}>{counts?.text ? <>{counts.add !== undefined ? <span className="sp-add">+{counts.add}</span> : null}{counts.add !== undefined && counts.del !== undefined ? ' ' : null}{counts.del !== undefined ? <span className="sp-del">−{counts.del}</span> : null} · </> : null}{card.what}</span>
              </div>
              {card.dir ? <p className="sp-card-dir" title={s.path}>{card.dir}</p> : null}
              <div className="sp-card-foot">
                <button type="button" className="sp-src" disabled={!file} onClick={() => file && dock.open('editor', file)} title={`${s.path}\n${card.what}${file ? '\nOpen it in the Editor' : '\nOutside a project folder, or not readable here.'}`}>
                  <span className={`sp-badge${card.changed ? ' t-accent' : ''}`} aria-hidden>{card.badge}</span>
                  <span className="sp-src-name">{card.title}</span>
                  {file ? <ArrowUpRight size={11} aria-hidden /> : null}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

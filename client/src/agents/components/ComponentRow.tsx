import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { ComponentView } from '@shared/components';
import { managedApi } from '../managed-api';
import { drawsAs, kindWord, listSummary, newerView, rowView, sameView, stranded, type RowCopy } from './model';
import { RENDERERS } from './registry';
import { CardHead } from './QuestionCard';

/**
 * Interactive components in a managed conversation (2026-11-25, docs/COMPONENTS.md): the row a component's first pointer
 * places (steps.ts), and the conversation's Components list. Both draw a record with its type's renderer (registry.ts), or
 * as its text when this build cannot (ComponentText).
 */

/** A record this build cannot draw (a newer schema, or a type it has no renderer for): its text, and one quiet line saying so. */
export function ComponentText({ view, agentName }: { view: ComponentView; agentName: string }) {
  const kind = view.type === 'question' ? 'Question' : `${view.type.slice(0, 1).toUpperCase()}${view.type.slice(1).replace(/-/g, ' ')}`;
  return <section className={`cmp-card cmp-text s-${view.state}`} role="group" aria-label={`${kind} from ${agentName}`}>
    <CardHead kind={kind} agentName={agentName} view={view} />
    <div className="cmp-body">
      <pre className="cmp-text-body">{view.text || '(No text.)'}</pre>
      <p className="cmp-note">This version of Lattice Aspect can’t show this card, so you see its text instead.</p>
    </div>
  </section>;
}

/** One record with its renderer, or as its text. */
export function ComponentBody({ view, sessionId, agentName, onView, onPutBackText, blocked, retryHold }: { view: ComponentView; sessionId: string; agentName: string; onView: (view: ComponentView) => void; onPutBackText: (text: string) => void; blocked?: string; retryHold?: boolean }) {
  const Renderer = view.drawable && drawsAs(view) === 'renderer' ? RENDERERS[view.type] : undefined;
  return Renderer && view.drawable ? <Renderer view={view} sessionId={sessionId} agentName={agentName} onView={onView} onPutBackText={onPutBackText} blocked={blocked} retryHold={retryHold} /> : <ComponentText view={view} agentName={agentName} />;
}

/** pointerRev: the newest revision a pointer event names for this component (a newer one than the row's copy is read again
 * when the snapshot does not hold the record). type: the pointer's type, which names the row's kind while no record is there.
 * blocked and retryHold: as the card's (registry.ts). */
interface RowProps { componentId: string; sessionId: string; view: ComponentView | undefined; agentName: string; onPutBackText: (text: string) => void; pointerRev?: number; type?: string; blocked?: string; retryHold?: boolean }
/**
 * A component's row. It draws the snapshot's record (`view`) whenever the snapshot holds one (model.ts rowView): a reply's
 * answer only while it is newer than the snapshot's, a fetched copy only while the snapshot does not hold the record (every
 * open one and the newest 20 others are in it), read again when a newer pointer revision arrives. Memoized on the record's
 * revision and delivery: a new snapshot redraws this row only when its own record changed, never the rest of the
 * transcript. No timer and no poll, and no request of its own while the snapshot holds the record.
 */
export const ComponentRow = memo(function ComponentRow({ componentId, sessionId, view, agentName, onPutBackText, pointerRev = 0, type, blocked, retryHold }: RowProps) {
  const [copy, setCopy] = useState<RowCopy>(), [missing, setMissing] = useState<{ gone: boolean; message: string }>();
  const pick = rowView(view, copy, pointerRev), askedFor = useRef(-1);
  useEffect(() => { if (pick.dropCopy) setCopy(undefined); }, [pick.dropCopy]);
  useEffect(() => {
    if (!pick.fetch || askedFor.current === pointerRev) return;
    askedFor.current = pointerRev;
    let live = true;
    void managedApi.component(sessionId, componentId).then((v) => { if (live) { setMissing(undefined); setCopy((prev) => (prev && prev.view.rev > v.rev ? prev : { view: v, from: 'fetch' })); } }, (e: Error & { status?: number }) => { if (live) setMissing({ gone: e.status === 404, message: e.message }); });
    return () => { live = false; };
  }, [pick.fetch, pointerRev, sessionId, componentId]);
  const shown = pick.view, kind = kindWord(shown?.type ?? type ?? 'question');
  return <div className="cmp-row" data-component={componentId}>
    {shown ? <ComponentBody view={shown} sessionId={sessionId} agentName={agentName} onView={(v) => setCopy((prev) => (prev && prev.view.rev > v.rev ? prev : { view: v, from: 'reply' }))} onPutBackText={onPutBackText} blocked={blocked} retryHold={retryHold} />
      : <div className="cmp-card cmp-missing" role="note">{missing?.gone ? `This ${kind}'s record is not on this PC any more.` : missing ? `This ${kind} could not be loaded: ${missing.message}` : `Loading the ${kind}…`}</div>}
  </div>;
}, (a, b) => a.componentId === b.componentId && a.sessionId === b.sessionId && a.agentName === b.agentName && a.onPutBackText === b.onPutBackText && a.pointerRev === b.pointerRev && a.type === b.type && a.blocked === b.blocked && a.retryHold === b.retryHold && sameView(a.view, b.view));

/**
 * The conversation's Components list: every component it has, newest first, so one stays findable once its pointer has left
 * the retained journal. Hidden while there is none; its summary says how many are open and how many answers are not sent.
 * What needs the person and has no row in the drawn transcript (model.ts stranded) opens it by itself and is drawn first,
 * from the snapshot; opening it reads the list route for the rest (50 a page, Load earlier). Each is drawn as in the
 * transcript: answered ones read only, open ones answerable.
 */
export function ComponentsList({ sessionId, total, agentName, byId, components, drawn, onPutBackText, blocked, retryHolds }: { sessionId: string; total: number; agentName: string; byId: ReadonlyMap<string, ComponentView>; components: readonly ComponentView[]; drawn: ReadonlySet<string>; onPutBackText: (text: string) => void; blocked?: string; retryHolds: ReadonlySet<string> }) {
  const [items, setItems] = useState<ComponentView[]>(), [next, setNext] = useState<string>(), [loading, setLoading] = useState(false), [error, setError] = useState(''), [open, setOpen] = useState(false);
  const first = useMemo(() => stranded(components, drawn), [components, drawn]), firstIds = useMemo(() => new Set(first.map((c) => c.id)), [first]);
  // what has no row opens the list by itself, once for each new set; the person may close it again
  const opened = useRef('');
  const firstKey = first.map((c) => c.id).join(',');
  useEffect(() => { if (firstKey && opened.current !== firstKey) { opened.current = firstKey; setOpen(true); } }, [firstKey]);
  const load = async (before?: string) => {
    setLoading(true); setError('');
    try { const page = await managedApi.components(sessionId, before); setItems((prev) => (before ? [...(prev ?? []), ...page.components.filter((c) => !prev?.some((p) => p.id === c.id))] : page.components)); setNext(page.next); }
    catch (e) { setError((e as Error).message); } finally { setLoading(false); }
  };
  if (!total) return null;
  const row = (c: ComponentView, view: ComponentView | undefined) => <ComponentRow key={c.id} componentId={c.id} sessionId={sessionId} view={view} agentName={agentName} onPutBackText={onPutBackText} blocked={blocked} retryHold={retryHolds.has(c.id)} />;
  return <details className="managed-earlier cmp-list" open={open} onToggle={(e) => { const now = e.currentTarget.open; setOpen(now); if (now && !items && !loading) void load(); }}>
    <summary>{listSummary(total, components)} · newest first</summary>
    <div className="cmp-list-body">
      {first.length ? <p className="cmp-note" role="note">{first.length === 1 ? 'This one needs you and is not in the conversation shown above:' : `These ${first.length} need you and are not in the conversation shown above:`}</p> : null}
      {first.map((c) => row(c, c))}
      {items?.filter((c) => !firstIds.has(c.id)).map((c) => row(c, newerView(c, byId.get(c.id))))}
      {loading ? <div className="faint" role="status">Loading…</div> : null}
      {error ? <div className="err" role="alert">{error} <button className="btn ghost sm" onClick={() => void load(items?.length ? next : undefined)}>Try again</button></div> : null}
      {next && !loading ? <button className="btn ghost sm" onClick={() => void load(next)}>Load earlier</button> : null}
    </div>
  </details>;
}

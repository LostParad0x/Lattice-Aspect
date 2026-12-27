import { useEffect, useState } from 'react';
import { CirclePause } from 'lucide-react';
import { PAUSE_KIND_LABEL, PAUSE_LEVEL_ABOUT, PAUSE_LEVEL_ACTION, PAUSE_LEVEL_LABEL, inFlight, pauseSummary, type PauseForceResult, type PauseSetLevel, type PauseStatus, type PauseWork, type PauseWorkState } from '@shared/pause';
import { sharedQuery, useShared } from '../queries/shared';
import { useDismiss } from '../components/TopBarMenus';
import { wsApi } from './api';

/**
 * Pause everything (upgrade plan 1.2, 2026-11-10): the one control over the work Agentic OS runs itself, in the top bar,
 * with its state repeated in the status bar while a pause is on (the tray menu has the same levels, desktop/main.ts).
 * It reads one answer, GET /api/pause: the level, every piece of app-run work with its state and who started it, and the
 * sessions the app only observes, which are listed as not ours to stop and never touched.
 *
 * Unlike the rest of the top bar this is a real action, not a layout action: setting a level holds the page key and
 * this start's approval token (setPause in api.ts). Hold, Drain and Release act at once. Cancel asks first, saying what it
 * asks to stop. Force asks first and lists exactly what would end and what would not, with why; only the pieces left
 * ticked are named in the request, and the service checks each one's ownership again before it ends anything.
 */
export const pauseQuery = sharedQuery<PauseStatus>(() => wsApi.pause(), (last) => (last && last.level !== 'off' ? 2000 : 8000));
export const usePause = (visible = true) => useShared(pauseQuery, visible);

const OPEN_EVENT = 'aos:pause:open';
/** Opens the control's panel from elsewhere (the status bar's line). */
export const openPausePanel = () => window.dispatchEvent(new Event(OPEN_EVENT));

const STATE_WORD: Record<PauseWorkState, string> = { running: 'Running', draining: 'Running, awaited', cancelling: 'Asked to stop', held: 'Held', stopped: 'Stopped' };
/** How long ago a time was, in words: 40 s, 12 min, 1.5 h. */
const span = (iso: string, now: number): string => {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return s < 90 ? `${s} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;
};
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The control in the top bar: its chip says the level, and opens the panel. */
export function PauseControl() {
  const { data, error } = usePause();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const [forced, setForced] = useState<PauseForceResult>();
  const ref = useDismiss(open, () => setOpen(false));
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener(OPEN_EVENT, show);
    return () => window.removeEventListener(OPEN_EVENT, show);
  }, []);
  const act = (what: string, run: () => Promise<PauseStatus>) => {
    setBusy(what);
    setFailed(undefined);
    void run()
      .then((status) => pauseQuery.set(status))
      .catch((err) => { setFailed((err as Error).message); pauseQuery.refresh(); })
      .finally(() => setBusy(undefined));
  };
  const setLevel = (level: PauseSetLevel) => { setForced(undefined); act(PAUSE_LEVEL_ACTION[level], () => wsApi.setPause(level)); };
  const force = (ids: string[]) => act('Force', async () => { const done = await wsApi.forcePause(ids); setForced(done); return done.status; });
  const level = data?.level ?? 'off', paused = level !== 'off', flying = data ? inFlight(data.counts) : 0;
  const says = data ? (paused ? `${pauseSummary(data)}. ${data.holding ?? ''}` : 'Pause everything. Nothing is paused now.') : error ? `The pause state could not be read: ${error}` : 'Pause everything';
  return (
    <div className="tb-menu pz" ref={ref}>
      <button className={`pz-chip${paused ? ` on l-${level}` : ''}`} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)} title={says} aria-label={paused ? `Pause everything: ${PAUSE_LEVEL_LABEL[level].toLowerCase()}, ${plural(flying, 'piece')} of work in flight. Open` : 'Pause everything. Nothing is paused. Open'}>
        <CirclePause size={17} aria-hidden />
        {paused ? <span className="pz-chip-text">{PAUSE_LEVEL_LABEL[level]}</span> : null}
        {paused && flying ? <b className="pz-chip-n">{flying}</b> : null}
      </button>
      {open ? (
        <div className="tb-pop pz-pop" role="dialog" aria-label="Pause everything">
          <PauseView status={data} error={failed ?? error} busy={busy} now={Date.now()} forced={forced} onLevel={setLevel} onForce={force} />
        </div>
      ) : null}
    </div>
  );
}

/** The status bar's line, only while a pause is on: the level and what is in flight and held. It opens the panel. */
export function PauseStatusItem() {
  const { data } = usePause();
  if (!data || data.level === 'off') return null;
  return (
    <button className={`ide-st-item ide-st-pause l-${data.level}`} onClick={openPausePanel} title={`${data.holding ?? ''} Open the pause control.`.trim()}>
      <CirclePause size={12} aria-hidden />
      {pauseSummary(data)}
    </button>
  );
}

function Row({ w, now }: { w: PauseWork; now: number }) {
  const when = w.state === 'stopped' ? (w.endedAt ? `stopped ${span(w.endedAt, now)} ago` : '') : w.since ? `for ${span(w.since, now)}` : '';
  return (
    <li className={`pz-row s-${w.state}`}>
      <div className="pz-row-head">
        <b title={w.title}>{w.title}</b>
        <span className="pz-state">{STATE_WORD[w.state]}</span>
      </div>
      <p className="pz-meta">{PAUSE_KIND_LABEL[w.kind]} · Started by: {w.startedBy}{when ? ` · ${when}` : ''}</p>
      {w.detail ? <p className="pz-detail">{w.detail}</p> : null}
    </li>
  );
}

function Section({ title, items, now, note }: { title: string; items: PauseWork[]; now: number; note?: string }) {
  if (!items.length) return null;
  return (
    <section className="pz-sec" aria-label={title}>
      <h4>{title} <span className="pz-n">{items.length}</span></h4>
      {note ? <p className="pz-faint">{note}</p> : null}
      <ul className="pz-list">{items.map((w) => <Row key={w.id} w={w} now={now} />)}</ul>
    </section>
  );
}

/**
 * The panel as drawn from one status (tests render it directly). confirm: which question is open when it is first drawn.
 */
export function PauseView({ status, error, busy, now, forced, confirm: initialConfirm, onLevel, onForce }: { status?: PauseStatus; error?: string; busy?: string; now: number; forced?: PauseForceResult; confirm?: 'cancel' | 'force'; onLevel: (level: PauseSetLevel) => void; onForce: (ids: string[]) => void }) {
  const [confirm, setConfirm] = useState<'cancel' | 'force' | undefined>(initialConfirm);
  // the pieces left out of a forced end; everything that can be ended is ticked until the owner unticks it
  const [left, setLeft] = useState<Set<string>>(new Set());
  if (!status) {
    return (
      <>
        <div className="tbp-head">Pause everything</div>
        {error ? <p className="pz-bad" role="alert">{error}</p> : <p className="pz-faint">Reading…</p>}
      </>
    );
  }
  const s = status, level = s.level, paused = level !== 'off';
  const flying = s.work.filter((w) => w.state === 'running' || w.state === 'draining' || w.state === 'cancelling');
  const held = s.work.filter((w) => w.state === 'held'), stopped = s.work.filter((w) => w.state === 'stopped');
  const acting = level === 'cancel' || level === 'force';
  const forceable = flying.filter((w) => w.force?.ok), unforceable = flying.filter((w) => !w.force?.ok);
  const chosen = forceable.filter((w) => !left.has(w.id));
  const toggle = (id: string) => setLeft((old) => { const next = new Set(old); if (!next.delete(id)) next.add(id); return next; });
  return (
    <>
      <div className="tbp-head">
        Pause everything
        <span className={`pz-level l-${level}`}>{PAUSE_LEVEL_LABEL[level]}</span>
      </div>
      <p className="pz-about">
        {PAUSE_LEVEL_ABOUT[level]}
        {paused ? ` Set by ${s.by ?? 'the owner'}${s.since ? `, ${span(s.since, now)} ago` : ''}.` : ' Conversations Lattice Aspect didn’t start are never paused or stopped from here.'}
        {paused && s.restored ? ' Lattice Aspect was paused when it last closed, so it opened paused.' : ''}
      </p>
      {error ? <p className="pz-bad" role="alert">{error}</p> : null}

      <div className="pz-levels" role="group" aria-label="Pause level">
        {(['hold', 'drain', 'cancel'] as const).map((l) => (
          <button key={l} className={`btn sm${!paused && l === 'hold' ? ' primary' : ''}`} aria-pressed={level === l} disabled={!!busy} title={PAUSE_LEVEL_ABOUT[l]} onClick={() => (l === 'cancel' ? setConfirm('cancel') : (setConfirm(undefined), onLevel(l)))}>
            {PAUSE_LEVEL_ACTION[l]}
          </button>
        ))}
        <span className="pz-grow" />
        {paused ? (
          <button className="btn sm primary" disabled={!!busy} title="Held work goes out again. Anything that was cancelled stays cancelled." onClick={() => (setConfirm(undefined), onLevel('off'))}>
            {PAUSE_LEVEL_ACTION.off}
          </button>
        ) : null}
      </div>
      {busy ? <p className="pz-faint" role="status">{busy}…</p> : null}

      {confirm === 'cancel' ? (
        <div className="pz-confirm" role="group" aria-label="Cancel work in flight">
          <p>
            <b>{flying.length ? `Ask ${plural(flying.length, 'piece')} of work to stop?` : 'Nothing is in flight now.'}</b> Each one is asked to stop in the way its AI tool allows. Nothing is ended by force.
            A message waiting behind an agent’s reply is cancelled with it, and its text is kept. Anything that starts while this level is set is asked too. Nothing cancelled starts again unless you start it.
          </p>
          {flying.length ? <ul className="pz-names">{flying.map((w) => <li key={w.id}>{w.title}</li>)}</ul> : null}
          <div className="pz-actions">
            <button className="btn sm ghost" onClick={() => setConfirm(undefined)}>Not now</button>
            <button className="btn sm danger" disabled={!!busy} onClick={() => (setConfirm(undefined), onLevel('cancel'))}>{flying.length ? 'Ask them to stop' : 'Set this level'}</button>
          </div>
        </div>
      ) : null}

      {s.notSaved ? <p className="pz-warn" role="status">{s.notSaved}</p> : null}
      {s.unread?.length ? <p className="pz-warn" role="status">Not read for this list, so it is not the whole of it: {s.unread.join('; ')}.</p> : null}
      {paused && s.leases ? <p className={s.leases.held ? 'pz-faint' : 'pz-warn'}>{s.leases.held ? `Heavy jobs on this PC wait too. None that is waiting starts until you release the pause. One already running carries on.${s.leases.running !== undefined ? ` Now ${s.leases.running} running and ${s.leases.waiting ?? 0} waiting. System › Heavy jobs lists them.` : ''}` : `Heavy jobs on this PC aren’t paused: ${s.leases.reason ?? 'the lease folder could not be written'}`}</p> : null}
      {paused ? (
        <p className="pz-drain" role="status">
          {flying.length ? `${plural(flying.length, 'piece')} of work still in flight.` : s.drained?.last ? `Nothing is in flight. The last piece ended at ${clock(s.drained.at)}: ${s.drained.last}.` : 'Nothing is in flight.'}
        </p>
      ) : null}

      <Section title="In flight" items={flying} now={now} />
      {acting && flying.length ? (
        confirm === 'force' ? (
          <div className="pz-confirm pz-force" role="group" aria-label="End by force">
            <p><b>End by force what did not stop?</b> The app stops only programs it started and can confirm, and checks each one again just before. This can’t be undone, and the work they were doing is lost.</p>
            {forceable.length ? (
              <ul className="pz-names">
                {forceable.map((w) => (
                  <li key={w.id}>
                    <label>
                      <input type="checkbox" checked={!left.has(w.id)} onChange={() => toggle(w.id)} />
                      <span><b>{w.title}</b>: ends {w.force?.ends ?? 'its own process'}</span>
                    </label>
                  </li>
                ))}
              </ul>
            ) : <p className="pz-faint">Nothing in flight can be ended by force now.</p>}
            {unforceable.length ? (
              <>
                <p className="pz-faint">Not ended, whatever you choose:</p>
                <ul className="pz-names">{unforceable.map((w) => <li key={w.id}><b>{w.title}</b>: {w.force?.why ?? 'a forced end does not apply to it'}</li>)}</ul>
              </>
            ) : null}
            <div className="pz-actions">
              <button className="btn sm ghost" onClick={() => setConfirm(undefined)}>Not now</button>
              <button className="btn sm danger" disabled={!!busy || !chosen.length} onClick={() => (setConfirm(undefined), onForce(chosen.map((w) => w.id)))}>
                {chosen.length ? `End ${plural(chosen.length, 'process', 'processes')} by force` : 'Nothing to end'}
              </button>
            </div>
          </div>
        ) : (
          <div className="pz-actions">
            <span className="pz-faint">{forceable.length ? `${plural(forceable.length, 'piece')} did not stop and can be ended by force.` : 'Nothing in flight can be ended by force yet.'}</span>
            <button className="btn sm danger" disabled={!!busy} onClick={() => setConfirm('force')} title="Shows exactly what would stop and what wouldn’t. Nothing stops until you confirm.">Force…</button>
          </div>
        )
      ) : null}
      {forced ? (
        <p className="pz-drain" role="status">
          {forced.ended.length ? `Ended by force: ${forced.ended.map((e) => e.title).join('; ')}.` : 'Nothing was ended by force.'}
          {forced.refused.length ? ` Refused: ${forced.refused.map((r) => `${r.title} (${r.why})`).join('; ')}.` : ''}
        </p>
      ) : null}

      <Section title="Held" items={held} now={now} note={paused ? 'Each goes out when you release the pause.' : undefined} />
      <Section title="Stopped during this pause" items={stopped} now={now} note="None of these starts again unless you start it." />

      {s.observed.sessions.length ? (
        <section className="pz-sec" aria-label="Not ours to stop">
          <h4>Not ours to stop <span className="pz-n">{s.observed.sessions.length + s.observed.more}</span></h4>
          <p className="pz-faint">Lattice Aspect didn’t start these conversations. It shows them but never stops them, at any pause level.</p>
          <ul className="pz-list">
            {s.observed.sessions.map((o) => (
              <li key={o.key} className="pz-row s-observed">
                <div className="pz-row-head">
                  <b title={o.title}>{o.title}</b>
                  <span className="pz-state">{o.state}</span>
                </div>
                <p className="pz-meta">{o.runtime} · in {o.where}</p>
              </li>
            ))}
          </ul>
          {s.observed.more ? <p className="pz-faint">and {s.observed.more} more.</p> : null}
        </section>
      ) : null}

      {!s.work.length && !s.observed.sessions.length ? <p className="pz-faint">Lattice Aspect runs nothing now and holds nothing.</p> : null}

      {s.log.length ? (
        <section className="pz-sec" aria-label="Changes of level">
          <h4>Changes of level</h4>
          <ul className="pz-log">
            {s.log.slice(-5).reverse().map((c) => (
              <li key={`${c.at}${c.to}`} title={c.note}>
                <span className="pz-when">{new Date(c.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                {PAUSE_LEVEL_LABEL[c.from]} to {PAUSE_LEVEL_LABEL[c.to]}, by {c.by} · {plural(inFlight(c.counts), 'piece')} in flight, {c.counts.held} held
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

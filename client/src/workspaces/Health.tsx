import { useEffect, useRef, useState, type Ref } from 'react';
import { CircleAlert, HeartPulse, RefreshCw, TriangleAlert } from 'lucide-react';
import { HEALTH_STATE_WORD, healthSummary, type HealthReport, type HealthRow } from '@shared/health';
import { sharedQuery, useShared } from '../queries/shared';
import { relTime } from '../components/ui';
import { dock } from './dock';
import { useWorkspaces } from './store';
import { wsApi } from './api';
import { PAGE_BUILD_CHECK, usePageBuild, withPageRow } from './buildStamp';

/**
 * Health in one place (upgrade plan 1.7, 2026-11-10; shared/health.ts): the list of what Agentic OS depends on, at the
 * top of the System panel, and one dot in the status bar that is quiet while all is well, amber for a warning and red
 * for a failure. Both read one answer, GET /api/system/health, once a minute however many readers there are. Reading it
 * runs nothing: the service's checks run on their own slow timer. "Run again" asks the service to run a check now; it
 * changes nothing on the PC, and like every POST it holds the page key.
 */
export const healthListQuery = sharedQuery<HealthReport>(() => wsApi.health(), () => 60_000);
export const useHealthList = (visible = true) => useShared(healthListQuery, visible);

/**
 * The dot (and a notification's click) asks the System panel to bring the Health list into view. The panel may not exist
 * yet (it is opened by the same click and loads on first show), so the request waits a few seconds for a panel to take it.
 */
const FOCUS_WAIT_MS = 5000;
let focusAskedAt = 0;
const focusListeners = new Set<() => void>();
function onHealthFocus(l: () => void): () => void {
  focusListeners.add(l);
  if (focusAskedAt && Date.now() - focusAskedAt < FOCUS_WAIT_MS) l();
  return () => void focusListeners.delete(l);
}
function takeHealthFocus(): boolean {
  const asked = focusAskedAt && Date.now() - focusAskedAt < FOCUS_WAIT_MS;
  focusAskedAt = 0;
  return !!asked;
}
/** Opens the System panel at the Health list. Opening a panel starts nothing. */
export function openHealth(): void {
  focusAskedAt = Date.now();
  for (const l of focusListeners) l();
  if (!dock.open('system')) focusAskedAt = 0;
}

const troubles = (r: HealthReport): HealthRow[] => r.rows.filter((x) => x.state === 'failing' || x.state === 'warning');

/** The dot's words on hover: the count, then the first few things that are wrong, each with its sentence. */
export function healthTitle(report: HealthReport | undefined, error?: string): string {
  if (!report) return error ? `The health list could not be read: ${error}` : 'Health: not read yet';
  const wrong = troubles(report);
  return [
    `Health: ${healthSummary(report)}`,
    ...wrong.slice(0, 4).map((x) => `${x.title}: ${x.sentence}`),
    wrong.length > 4 ? `and ${wrong.length - 4} more` : '',
    error ? `The latest read failed: ${error}` : '',
  ].filter(Boolean).join('\n');
}

/** The status bar's dot as drawn from one report (tests render it directly). Without onOpen it is not a button. */
export function HealthDotView({ report, error, onOpen }: { report?: HealthReport; error?: string; onOpen?: () => void }) {
  if (!report && !error) return null;
  const tone = report?.state === 'failing' ? 'failing' : report?.state === 'warning' ? 'warning' : 'quiet';
  const wrong = report ? report.counts.failing + report.counts.warning : 0;
  const says = report ? healthSummary(report) : 'not read';
  const body = (
    <>
      <i className="hl-dot" aria-hidden />
      {tone === 'quiet' ? null : <span className="hl-dot-n">{wrong}</span>}
    </>
  );
  const cls = `ide-st-item hl-st ${tone}`;
  const title = healthTitle(report, error);
  if (!onOpen) return <span className={cls} title={title} role="status" aria-label={`Health: ${says}`}>{body}</span>;
  return (
    <button className={cls} title={`${title}\nClick for the Health list in the System panel.`} aria-label={`Health: ${says}. Opens the Health list in the System panel.`} onClick={onOpen}>
      {body}
    </button>
  );
}

/** The status bar's dot: quiet while all is well, amber for a warning, red for a failure. A click opens the list. */
export function HealthDot() {
  const { data, error } = useHealthList();
  const page = usePageBuild();
  const canOpen = useWorkspaces((s) => !!s.activeId);
  return <HealthDotView report={withPageRow(data, page?.row)} error={error} onOpen={canOpen ? openHealth : undefined} />;
}

function Row({ row, busy, onRun }: { row: HealthRow; busy?: string; onRun?: (check?: string) => void }) {
  return (
    <li className={`hl-row s-${row.state}`}>
      <div className="hl-row-head">
        {row.state === 'failing' ? <CircleAlert size={13} aria-hidden /> : row.state === 'warning' ? <TriangleAlert size={13} aria-hidden /> : <i className="hl-mark" aria-hidden />}
        <b>{row.title}</b>
        <span className="hl-state">{HEALTH_STATE_WORD[row.state]}</span>
      </div>
      <p className="hl-says">{row.sentence}</p>
      {row.fix ? (
        <p className="hl-fix">
          <span className="hl-fix-word">Fix</span> {row.fix}
        </p>
      ) : null}
      <p className="hl-when faint tiny">
        Checked {relTime(row.ranAt)}
        {onRun ? (
          <>
            {' · '}
            <button className="hl-again" disabled={!!busy} onClick={() => onRun(row.check)}>
              {busy === row.check ? 'Checking…' : 'Run again'}
            </button>
          </>
        ) : null}
      </p>
    </li>
  );
}

/**
 * The section as drawn from one report (tests render it directly): what is failing first, then the warnings, then what
 * could not be checked, each with its fix line; what is fine is folded away, and when nothing is wrong it is one line.
 */
export function HealthView({ report, error, busy, onRun, sectionRef }: { report?: HealthReport; error?: string; busy?: string; onRun?: (check?: string) => void; sectionRef?: Ref<HTMLElement> }) {
  const shown = report?.rows.filter((x) => x.state !== 'ok') ?? [];
  const fine = report?.rows.filter((x) => x.state === 'ok' && !x.off) ?? [];
  const off = report?.rows.filter((x) => x.state === 'ok' && x.off) ?? [];
  const wrong = report ? report.counts.failing + report.counts.warning : 0;
  return (
    <section ref={sectionRef} className="sy-sec hl" aria-label="Health" tabIndex={-1}>
      <h3>
        <HeartPulse size={13} aria-hidden /> Health
        <span className="grow" />
        {report && onRun ? (
          <button className="btn sm hl-all" disabled={!!busy} onClick={() => onRun()} title="Runs every check again now. It changes nothing on this PC.">
            <RefreshCw size={11} aria-hidden /> {busy === 'all' ? 'Checking…' : 'Run all again'}
          </button>
        ) : null}
      </h3>
      {error ? <p className="sy-bad" role="alert">{report ? `The latest read failed: ${error}` : error}</p> : null}
      {!report && !error ? <p className="faint">Reading…</p> : null}
      {report && !report.rows.length ? <p className="faint">No check has run yet. The first look comes a few seconds after Lattice Aspect starts.</p> : null}
      {report && fine.length && !shown.length ? (
        <p className="hl-clear" role="status">
          <i className="hl-mark ok" aria-hidden /> All clear: {fine.length} check{fine.length === 1 ? '' : 's'} fine.
        </p>
      ) : null}
      {report && shown.length ? (
        <>
          <p className={`hl-sum${report.counts.failing ? ' failing' : wrong ? ' warning' : ''}`} role="status">
            {wrong ? healthSummary(report) : 'Nothing is failing'}
            {report.counts.unknown ? ` · ${report.counts.unknown} not known` : ''}
            {fine.length ? ` · ${fine.length} fine` : ''}
          </p>
          <ul className="hl-list" aria-label="What needs a look">
            {shown.map((row) => <Row key={row.id} row={row} busy={busy} onRun={row.check === PAGE_BUILD_CHECK ? undefined : onRun} />)}
          </ul>
        </>
      ) : null}
      {report && fine.length ? (
        <details className="hl-fine">
          <summary>{shown.length ? `${fine.length} fine` : 'What was checked'}</summary>
          <ul className="hl-fine-list">
            {fine.map((row) => (
              <li key={row.id}>
                <b>{row.title}</b> {row.sentence}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {off.length ? (
        <details className="hl-fine">
          <summary>Off ({off.length})</summary>
          <ul className="hl-fine-list">
            {off.map((row) => <li key={row.id}><b>{row.title}</b> {row.sentence}</li>)}
          </ul>
        </details>
      ) : null}
      {report && report.rows.length ? <p className="faint tiny">Read {relTime(report.checkedAt)}. Each check runs by itself every 5 to 30 minutes. Checks only read, and each has a time limit.</p> : null}
    </section>
  );
}

/** System › Health, at the top of the panel. It takes the dot's request to come into view. */
export function HealthSection({ visible }: { visible: boolean }) {
  const { data: listed, error } = useHealthList(visible);
  const page = usePageBuild(visible);
  const data = withPageRow(listed, page?.row);
  const [busy, setBusy] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!visible) return;
    return onHealthFocus(() =>
      requestAnimationFrame(() => {
        const el = ref.current;
        if (!el || !takeHealthFocus()) return;
        el.scrollIntoView({ block: 'start', behavior: 'smooth' });
        el.focus({ preventScroll: true });
      }),
    );
  }, [visible]);
  const run = (check?: string) => {
    setBusy(check ?? 'all');
    setFailed(undefined);
    void wsApi
      .runHealth(check)
      .then((report) => healthListQuery.set(report))
      .catch((err) => setFailed((err as Error).message))
      .finally(() => setBusy(undefined));
  };
  return <HealthView report={data} error={failed ?? error} busy={busy} onRun={run} sectionRef={ref} />;
}

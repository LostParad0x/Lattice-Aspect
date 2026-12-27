import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, ExternalLink, RotateCw } from 'lucide-react';
import { wsApi } from '../workspaces/api';
import type { AssessOptions, AssessmentView, CompareItemView, CompareResultView, EvidenceQuery, EvidenceView, LadderRow, SourceSheet } from '@shared/local-assessment-view';
import { TIGHT_LABEL, TIGHT_WORDS } from '@shared/local-hardware';
import { sizeText } from '@shared/local-oneclick';
import { shortCardName } from '@shared/local-setup';

/**
 * "Can it run here?" (Model Intelligence slice 1, 2026-11-24; the plan qa/plans/model-intelligence-screens-plan-2026-11-24.md,
 * approved by the owner "as recommended"; docs/LOCAL-MODELS.md §29). At the top of an opened result in Find a model on
 * Hugging Face: three plain answers (Can it run here? How it would run. How well.), the calm centre of the sheet, and one
 * step away, Show the working: the memory arithmetic, each source as its own sheet, the window ladder with how each window
 * is known, the constraints, and the selectors. A selector asks again from the saved copy; nothing new goes to the network.
 *
 * The words are the shared table's (shared/local-assessment-view.ts), the same the agents and the voice read. An estimate is
 * never drawn as measured: a measured sheet is solid with its card and date, "measured on another card" is solid with what
 * differs, an estimate is dashed, headed Estimate in the caution colour, with its fixed line. Every colour is a theme token;
 * the accent only on buttons and the chosen row.
 */

export interface VerdictProps {
  view: AssessmentView;
  /** Show the working is open. */
  working: boolean;
  /** A selector's answer is being asked. */
  busy?: boolean;
  onWorking?: (open: boolean) => void;
  onOptions?: (options: AssessOptions) => void;
  onFindGguf?: (term: string) => void;
  onRefresh?: () => void;
}

const tokens = (n: number) => n.toLocaleString('en-US');
/** When a selector goes back to Hugging Face, exactly (M2, review of 2026-11-24; server/local/routes.ts hubOpened). */
export const SELECTOR_WORDS = 'Each change is worked out from the copy read when this opened, and nothing is sent, for 10 minutes. After that a public repository still answers from its saved copy; a gated or private one, or one whose copy could not be saved, is read from Hugging Face again (its file list and first megabyte).';

/** The three answers, then the door to the working. */
export function ModelVerdict(p: VerdictProps) {
  const v = p.view;
  const id = useId();
  const stale = v.fresh.status !== 'live';
  return (
    <section className={`ma ma-${v.style} ma-sig-${v.signal}`} aria-label="Can it run here?" aria-busy={p.busy || undefined}>
      <dl className="ma-answers">
        <div className="ma-row ma-can">
          <dt>Can it run here?</dt>
          <dd>
            <span className="ma-verdict">
              <span className="ma-mark" aria-hidden />
              <b>{v.says}</b>
              {v.detail ? <span className="ma-detail">{`: ${v.detail}`}</span> : null}
            </span>
            {v.why ? <span className="ma-why">{v.why}</span> : null}
          </dd>
        </div>
        <div className="ma-row">
          <dt>How it would run</dt>
          <dd>{v.how ? <span className="ma-how">{v.how.says}</span> : <span className="faint">Not here: Lattice Aspect would not run it as it is.</span>}</dd>
        </div>
        <div className="ma-row">
          <dt>How well</dt>
          <dd>
            <span>{v.howWell.says}</span>
            {v.howWell.url ? (
              <a className="ma-src" href={v.howWell.url} target="_blank" rel="noreferrer">
                {v.howWell.source ?? 'its source'} <ExternalLink size={11} aria-hidden />
              </a>
            ) : null}
          </dd>
        </div>
      </dl>
      {stale ? (
        <p className={`ma-fresh tiny${v.fresh.status === 'offline' || v.fresh.status === 'paused' ? ' ma-caution' : ' faint'}`} role="status">
          {v.fresh.says}
          {v.fresh.status === 'offline' && p.onRefresh ? (
            <button type="button" className="ide-link ma-retry" onClick={p.onRefresh}>
              <RotateCw size={11} aria-hidden /> Try again
            </button>
          ) : null}
        </p>
      ) : null}
      <div className="ma-foot">
        <button type="button" className="ide-link ma-door" aria-expanded={p.working} aria-controls={id} onClick={() => p.onWorking?.(!p.working)}>
          <ChevronRight size={13} className="ma-chev" aria-hidden /> {p.working ? 'Hide the working' : 'Show the working'}
        </button>
        {v.findGguf ? (
          <button type="button" className="btn sm" onClick={() => p.onFindGguf?.(v.findGguf!)}>
            Find a GGUF version
          </button>
        ) : null}
        {p.busy ? <span className="faint tiny" role="status">Working it out again…</span> : null}
      </div>
      {p.working ? <AssessmentWorking id={id} {...p} /> : null}
    </section>
  );
}

/** The working: the selectors first (they change everything under them), then the memory, the windows, the sources and the
 * constraints. */
export function AssessmentWorking(p: VerdictProps & { id?: string }) {
  const v = p.view, s = v.selectors;
  const set = (o: AssessOptions) => p.onOptions?.(o);
  const disabled = !!p.busy;
  return (
    <div className="ma-working" id={p.id}>
      <fieldset className="ma-sel" disabled={disabled}>
        <legend className="ma-cap">Work it out for</legend>
        {s.card ? (
          <label className="ma-field">
            <span className="ma-label">Card</span>
            <select className="select" value={s.card.value} onChange={(e) => set({ card: e.target.value })}>
              {s.card.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
        ) : null}
        <label className="ma-field">
          <span className="ma-label">Engine and backend</span>
          <select className="select" value={s.backend.value} onChange={(e) => set({ backend: e.target.value as AssessOptions['backend'] })}>
            {s.backend.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </label>
        {s.choice ? (
          <label className="ma-field">
            <span className="ma-label">Quantisation</span>
            <select className="select" value={s.choice.value} onChange={(e) => set({ choice: e.target.value })}>
              {s.choice.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
        ) : null}
        {s.window ? (
          <label className="ma-field">
            <span className="ma-label">Window</span>
            <select className="select" value={String(s.window.value)} onChange={(e) => set({ window: Number(e.target.value) })}>
              {s.window.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
        ) : null}
        <label className="ma-field">
          <span className="ma-label">KV cache</span>
          <select className="select" value={s.kv.value} onChange={(e) => set({ kv: e.target.value as AssessOptions['kv'] })}>
            {s.kv.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </label>
        {s.projector.offered ? (
          <label className="ma-field ma-check">
            <input type="checkbox" checked={s.projector.value} onChange={(e) => set({ projector: e.target.checked })} />
            <span className="ma-label">Vision projector loaded</span>
          </label>
        ) : null}
        <p className="faint tiny ma-sel-note">{SELECTOR_WORDS}</p>
      </fieldset>

      <section className="ma-part" aria-label="The memory">
        <h5 className="ma-cap">The memory{v.memory.window ? ` at ${tokens(v.memory.window)} tokens` : ''}</h5>
        {v.memory.lines.length ? (
          <ul className="ma-lines">
            {v.memory.lines.map((l, i) => <li key={`${i}-${l}`}>{l}</li>)}
          </ul>
        ) : <p className="faint tiny">Not worked out: its size and layer facts are not known.</p>}
      </section>

      {v.ladder.length ? <Ladder rows={v.ladder} note={v.ladderNote} /> : null}

      <section className="ma-part" aria-label="Sources">
        <h5 className="ma-cap">Sources</h5>
        {v.sources.map((x, i) => <Sheet key={`${x.kind}-${i}`} s={x} />)}
      </section>

      {v.constraints.length ? (
        <section className="ma-part" aria-label="Constraints">
          <h5 className="ma-cap">Constraints</h5>
          <ul className="ma-lines">
            {v.constraints.map((c) => <li key={c}>{c}</li>)}
          </ul>
        </section>
      ) : null}
      {v.missing.length ? (
        <section className="ma-part" aria-label="Not known">
          <h5 className="ma-cap">Not known</h5>
          <ul className="ma-lines">
            {v.missing.map((m) => <li key={m}>{m}</li>)}
          </ul>
        </section>
      ) : null}
      <p className="faint tiny ma-fresh-line">{v.fresh.says}</p>
    </div>
  );
}

const fitWords = (r: LadderRow) => (r.fits ? 'fits' : r.known === 'not known' ? 'not known' : 'does not fit');

/** The window ladder: each window, whether it fits, how that is known, and what it needs. */
function Ladder({ rows, note }: { rows: LadderRow[]; note: string | null }) {
  return (
    <section className="ma-part" aria-label="Windows">
      <h5 className="ma-cap">Windows on this card</h5>
      <table className="ma-ladder ui-table">
        <thead>
          <tr>
            <th scope="col">Window</th>
            <th scope="col">Here</th>
            <th scope="col">How it is known</th>
            <th scope="col">Needs</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.tokens} className={`${r.chosen ? 'ma-on' : ''}${r.fits ? '' : ' ma-no'}`.trim() || undefined}>
              <td>
                {tokens(r.tokens)}
                {r.chosen ? <span className="ma-tag">chosen</span> : null}
                {r.own ? <span className="faint"> (its own limit)</span> : null}
              </td>
              <td className={r.tight ? 'ma-tight' : r.fits ? 'ma-fits' : r.known === 'not known' ? 'faint' : 'ma-nofit'}>{r.tight ? TIGHT_LABEL : fitWords(r)}{r.short && r.fits ? ', short' : ''}</td>
              <td><span className={`ma-known ma-known-${r.known === 'not known' ? 'none' : r.known}`}>{r.how}</span></td>
              <td className="ma-num">{r.needGiB !== null ? `${r.needGiB} GiB` : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {/* the estimator's "Tight, may spill": offered, never chosen for the person; its sentence once under the table */}
      {rows.some((r) => r.tight) ? <p className="tiny ma-caution-text">{TIGHT_WORDS}</p> : null}
      {note ? <p className="faint tiny">{note}</p> : null}
    </section>
  );
}

/** One source as its own sheet: measured solid with its card and date; measured on another card solid with what differs; an
 * estimate dashed with its fixed line; what was read from Hugging Face plain. */
export function Sheet({ s }: { s: SourceSheet }) {
  const kind = s.kind === 'estimate' ? 'Estimate' : s.title;
  return (
    <div className={`lc-spec ma-sheet${s.kind === 'estimate' ? ' lc-est' : ''}`} aria-label={s.title}>
      <p className="lc-run-head">
        <span className={`lc-run-kind${s.kind === 'estimate' ? ' ma-caution' : ''}`}>{kind}</span>
        <span className="lc-run-from">
          {[s.card, s.date].filter(Boolean).join(' · ')}
          {s.url ? (
            <>
              {s.card || s.date ? ' · ' : ''}
              <a href={s.url} target="_blank" rel="noreferrer" title={s.url}>{s.source ?? 'source'}</a>
            </>
          ) : s.source ? `${s.card || s.date ? ' · ' : ''}${s.source}` : ''}
        </span>
      </p>
      {s.differs?.length ? (
        <ul className="ma-lines ma-differs" aria-label="What differs">
          {s.differs.map((d) => <li key={d}>{`Differs: ${d}`}</li>)}
        </ul>
      ) : null}
      <ul className="ma-lines">
        {s.lines.map((l, i) => <li key={`${i}-${l}`} className={s.kind === 'estimate' && i === s.lines.length - 1 ? 'faint' : undefined}>{l}</li>)}
      </ul>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ Compare (Model Intelligence slice 3)

export interface CompareViewProps {
  result: CompareResultView;
  busy?: boolean;
  /** Another download or setup is already running. */
  running?: boolean;
  refusal?: string;
  onOpen?: (item: CompareItemView) => void;
  onSetUp?: (item: CompareItemView) => void;
  onRefresh?: () => void;
}

/** Side-by-side comparison of 1 to 3 Hugging Face models (Model Intelligence slice 3, 2026-11-25): 2–3 columns when wide,
 * stacked when narrow. Each column carries its verdict's border style and signal colour, window kept here, file size,
 * measured speed (or not measured), licence, sources, and Download and set up (disabled with the same sentence when
 * blocked or waiting for a tight-window choice). */
export function CompareView(p: CompareViewProps) {
  const { result } = p;
  return (
    <section className="mc" aria-label="Compare models">
      <div className="mc-top">
        <p className="faint tiny mc-ranked">{result.rankedBy}</p>
        {p.onRefresh ? (
          <button type="button" className="ide-link ma-retry" disabled={p.busy} onClick={p.onRefresh}>
            <RotateCw size={11} aria-hidden /> Read again
          </button>
        ) : null}
      </div>
      <div className="mc-grid" data-cols={result.items.length}>
        {result.items.map((item) => (
          <CompareColumn key={item.target} item={item} busy={p.busy} running={p.running} onOpen={p.onOpen} onSetUp={p.onSetUp} />
        ))}
      </div>
      {p.refusal ? <p className="sy-bad tiny" role="alert">{p.refusal}</p> : null}
    </section>
  );
}

/** Display-only comparison column (model-card interface B2, 2026-11-26): shared by the Local models Compare tab
 * (`showMemory={false}`, panel buttons as `children`) and conversation model-choice cards (`showMemory={true}`, card actions
 * as `children`). No callbacks. */
export function CompareColumnFace({ item, showMemory = false, children }: { item: CompareItemView; showMemory?: boolean; children?: ReactNode }) {
  const v = item.assessment;
  const o = item.opened;
  const shortName = o?.name ?? (item.repo.includes('/') ? item.repo.slice(item.repo.indexOf('/') + 1) : item.repo);
  const chosen = o && v?.how?.choice ? o.choices.find((c) => c.id === v.how!.choice && c.offered) : o?.pick ? o.choices.find((c) => c.id === o.pick!.id && c.offered) : o?.choices.find((c) => c.offered);
  const launch = v?.launch && chosen && v.launch.choice === chosen.id ? v.launch : v?.launch ?? null;
  const here = chosen?.here;
  const free = o?.target?.freeBytes ?? null;
  const short = !!chosen && !here && chosen.totalBytes !== null && free !== null && chosen.totalBytes + 1024 ** 3 > free;
  const blocked = !!launch?.blocked || !!launch?.needsChoice;
  const winText = !v ? '—'
    : launch?.blocked ? 'No window fits plainly'
      : launch?.needsChoice ? `${TIGHT_LABEL} (open to choose)`
        : launch && launch.window ? `${tokens(launch.window)} tokens${v.how?.card ? ` on ${shortCardName(v.how.card)}` : ''}`
          : v.how?.window ? `${tokens(v.how.window)} tokens` : 'None';
  const sizeLine = chosen ? `${chosen.label} · ${chosen.totalBytes !== null ? sizeText(chosen.totalBytes) : 'size unknown'}${here ? ' (on this PC)' : ''}` : 'No GGUF choice offered';
  const memoryLine = !v
    ? 'Not worked out'
    : v.memory.needGiB !== null
      ? `${v.memory.needGiB.toFixed(1)} GiB needed${v.memory.freeGiB !== null ? ` of ${v.memory.freeGiB.toFixed(1)} GiB free` : ''} (${v.memory.basis === 'measured' ? 'measured' : 'estimated'}${v.memory.window ? `, at ${tokens(v.memory.window)} tokens` : ''})`
      : v.memory.weightsGiB !== null
        ? `${v.memory.weightsGiB.toFixed(1)} GiB weights (${v.memory.basis === 'measured' ? 'measured' : v.memory.basis === 'estimated' ? 'estimated' : 'basis unknown'})`
        : 'Not worked out (basis unknown)';
  const sourcesLine = v?.sources.length ? v.sources.map((s) => (s.date ? `${s.title} (${s.date})` : s.title)).join(' · ') : 'None';
  const cls = v ? `mc-col ma ma-${v.style} ma-sig-${v.signal}` : 'mc-col ma ma-plain ma-sig-none';
  return (
    <article className={cls} aria-label={`Rank ${item.rank}: ${item.repo}`}>
      <header className="mc-head">
        <span className="mc-rank">{`#${item.rank}`}</span>
        <div className="mc-title">
          <b title={item.repo}>{shortName}</b>
          <span className="faint tiny">
            {o ? `by ${o.author}` : item.repo}
            {o?.page ? (
              <>
                {' · '}
                <a href={o.page} target="_blank" rel="noreferrer" className="hf-page">
                  HF <ExternalLink size={10} aria-hidden />
                </a>
              </>
            ) : null}
          </span>
        </div>
      </header>
      {item.error || !v ? (
        <p className="sy-warn tiny mc-err" role="alert">{item.error ?? 'Could not be assessed.'}</p>
      ) : (
        <>
          <dl className="mc-rows">
            <div className="mc-row">
              <dt>Verdict</dt>
              <dd>
                <span className="mc-verdict">
                  <span className="ma-mark" aria-hidden />
                  <b>{v.says}</b>
                </span>
                {v.detail ? <span className="faint tiny">{v.detail}</span> : null}
                {v.why ? <span className="mc-why">{v.why}</span> : null}
              </dd>
            </div>
            <div className="mc-row">
              <dt>Window kept here</dt>
              <dd className="ma-how">{winText}</dd>
            </div>
            <div className="mc-row">
              <dt>Size</dt>
              <dd>{sizeLine}</dd>
            </div>
            {showMemory ? (
              <div className="mc-row">
                <dt>Memory</dt>
                <dd>{memoryLine}</dd>
              </div>
            ) : null}
            <div className="mc-row">
              <dt>Speed</dt>
              <dd>{v.howWell.says}</dd>
            </div>
            <div className="mc-row">
              <dt>Licence</dt>
              <dd>{o?.licence ?? 'not stated'}</dd>
            </div>
            <div className="mc-row">
              <dt>Sources</dt>
              <dd className="faint tiny">{sourcesLine}</dd>
            </div>
          </dl>
          {blocked && launch?.says ? <p className="tiny ma-caution-text mc-block">{launch.says}</p> : null}
          {short ? <p className="sy-warn tiny mc-block">Not enough free space on the models drive (with 1 GiB kept spare).</p> : null}
        </>
      )}
      {children ? <div className="mc-acts">{children}</div> : null}
    </article>
  );
}

function CompareColumn({ item, busy, running, onOpen, onSetUp }: { item: CompareItemView; busy?: boolean; running?: boolean; onOpen?: (item: CompareItemView) => void; onSetUp?: (item: CompareItemView) => void }) {
  const v = item.assessment;
  const o = item.opened;
  const chosen = o && v?.how?.choice ? o.choices.find((c) => c.id === v.how!.choice && c.offered) : o?.pick ? o.choices.find((c) => c.id === o.pick!.id && c.offered) : o?.choices.find((c) => c.offered);
  const launch = v?.launch && chosen && v.launch.choice === chosen.id ? v.launch : v?.launch ?? null;
  const here = chosen?.here;
  const free = o?.target?.freeBytes ?? null;
  const short = !!chosen && !here && chosen.totalBytes !== null && free !== null && chosen.totalBytes + 1024 ** 3 > free;
  const blocked = !!launch?.blocked || !!launch?.needsChoice;
  const canSetUp = !!o && !!chosen && chosen.offered && !busy && !(running && !here) && !short && !blocked;
  return (
    <CompareColumnFace item={item} showMemory={false}>
      {v && o && chosen ? (
        <button type="button" className="btn sm primary" disabled={!canSetUp} title={blocked ? launch?.says : short ? 'Not enough free space' : undefined} onClick={() => onSetUp?.(item)}>
          {here ? 'Set it up' : 'Download and set up'}
        </button>
      ) : null}
      <button type="button" className="btn sm" disabled={busy} onClick={() => onOpen?.(item)}>
        Open
      </button>
    </CompareColumnFace>
  );
}

// ------------------------------------------------------------------------------------------------ Evidence (Model Intelligence slice 4)

/** Evidence sheets for On this PC rows and the running status card (Model Intelligence slice 4, 2026-11-25): reuses Sheet
 * so verified-on-this-PC, measured-elsewhere and saved-copy sheets look identical everywhere. */
export function EvidenceSheets({ view, loading, error, onClose }: { view?: EvidenceView; loading?: boolean; error?: string; onClose?: () => void }) {
  return (
    <section className="ev-box" aria-label="Evidence on this PC">
      <div className="ev-head">
        <span className="ma-cap">Evidence</span>
        {view?.verifiedHere ? <span className="ev-badge">Verified on this PC</span> : null}
        {onClose ? (
          <button type="button" className="ide-link tiny" onClick={onClose}>
            Hide
          </button>
        ) : null}
      </div>
      {error ? (
        <p className="sy-bad tiny" role="alert">{`Evidence could not be read: ${error}`}</p>
      ) : loading || !view ? (
        <p className="faint tiny" role="status">Reading recorded evidence…</p>
      ) : view.sources.length ? (
        <div className="ev-sheets">
          {view.sources.map((s, i) => <Sheet key={`${s.kind}-${s.title}-${i}`} s={s} />)}
        </div>
      ) : (
        <p className="faint tiny">{view.note ?? 'No measurements or verified runs on this PC are recorded for this model yet.'}</p>
      )}
    </section>
  );
}

/** Loads GET /api/local/models/evidence (zero network) only when opened, keeping panel loads free of extra requests. */
export function EvidenceDrawer({ query, open, onClose }: { query: EvidenceQuery; open: boolean; onClose?: () => void }) {
  const [view, setView] = useState<EvidenceView>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);
  const key = `${query.repo ?? ''}|${query.revision ?? ''}|${query.file ?? ''}|${query.sha256 ?? ''}`;
  useEffect(() => {
    if (!open) return;
    setLoading(true);
    setError(undefined);
    wsApi
      .localEvidence(query)
      .then((v) => { if (live.current) setView(v); })
      .catch((e) => { if (live.current) setError((e as Error).message); })
      .finally(() => { if (live.current) setLoading(false); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, key]);
  if (!open) return null;
  return <EvidenceSheets view={view} loading={loading} error={error} onClose={onClose} />;
}

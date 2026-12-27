import { CalendarRange, Clock3, Power, RefreshCw, TriangleAlert } from 'lucide-react';
import { AgentMark, ProviderTag, identStyle } from '../../../teams/identity';
import type { Backend } from '@shared/unified';
import { Part, ProviderMark, SceneRoot, StillOrb, type SampleTone } from './common';
import type { Scene, SceneProps } from './types';
import '../../../styles/home.css';
import '../../../styles/home-glass.css';
import '../../../platform/usage-page.css';

/**
 * Home and Usage (Theme Studio scene): Home's figures strip, thread cards, active-project rows with their counts and
 * recency tracks and an empty to-do list (workspaces/Home.tsx, inside `.hm-stage` and `.hm` as Home draws them); then the
 * Usage page's cards (platform/UsagePage.tsx: healthy, near its limit, stale, switched off) and the token activity chart
 * with its legend, day labels and runtime colours (platform/UsageActivity.tsx, the `rt-*` classes). Sample figures only.
 */

function Figures() {
  const figures: Array<{ id: string; value: string; label: string; note?: string; tone?: 'busy' | 'waits' | 'stale' }> = [
    { id: 'working', value: '1', label: 'working now', tone: 'busy' },
    { id: 'open', value: '3', label: 'threads open', note: '1 needs you', tone: 'waits' },
    { id: 'projects', value: '2', label: 'projects active', note: '1 quiet' },
    { id: 'todos', value: '0', label: 'to-dos open' },
    { id: 'usage', value: '64%', label: 'Sample runtime left', note: 'read 7 h ago', tone: 'stale' },
  ];
  return (
    <ul className="hm-figures no-news" role="list" aria-label="At a glance" style={{ ['--hm-figs' as string]: figures.length }}>
      {figures.map((f) => (
        <li key={f.id} className={`hm-figure${f.tone ? ` t-${f.tone}` : ''}`}>
          <b>{f.value}</b>
          <span>{f.label}</span>
          {f.note ? <em>{f.note}</em> : null}
        </li>
      ))}
    </ul>
  );
}

function Label({ title, count }: { title: string; count?: string }) {
  return (
    <div className="hm-label">
      <h2>{title}</h2>
      {count ? <span className="hm-count">{count}</span> : null}
    </div>
  );
}

const THREADS: Array<{ name: string; slot: number; tone: SampleTone; line: string; provider: Backend; where: string }> = [
  { name: 'Agent A', slot: 0, tone: 'busy', line: 'Working · 2 min', provider: 'claude', where: 'Managed · Sample project' },
  { name: 'Agent B', slot: 1, tone: 'waits', line: 'Needs you · approval', provider: 'codex', where: 'Managed · Sample project' },
];

function Threads() {
  return (
    <section className="hm-sec hm-threads" aria-label="Active threads">
      <Label title="Active threads" count="1 working · 3 open · 1 needs you" />
      <ul className="hm-cards" role="list">
        {THREADS.map((m, i) => (
          <li key={m.name} className={`hm-card t-${m.tone}`} style={{ ...identStyle(m.slot), ['--hm-i' as string]: i }}>
            <button type="button" className="hm-row hm-thread">
              <StillOrb slot={m.slot} tone={m.tone} size={44} />
              <span className="hm-row-text">
                <span className="hm-row-name"><b>{m.name}</b><AgentMark slot={m.slot} size={9} /></span>
                <span className="hm-row-sub"><i className={`fr-dot t-${m.tone}`} aria-hidden />{m.line}</span>
                <span className="hm-row-meta"><ProviderTag provider={m.provider} /> <span>{m.where}</span></span>
                {m.tone === 'busy' ? <span className="fr-trace hm-trace" aria-hidden /> : null}
              </span>
            </button>
          </li>
        ))}
        <li className="hm-card-more">+1 more open</li>
      </ul>
    </section>
  );
}

function Projects() {
  const rows = [
    { name: 'Sample project', working: 1, idle: 2, sub: 'touched 4 min ago · by an agent', commit: 'Sample commit subject', fill: 96 },
    { name: 'Second sample', working: 0, idle: 1, sub: 'touched 9 days ago · by you', commit: undefined, fill: 41 },
  ];
  return (
    <section className="hm-sec hm-projects" aria-label="Active projects">
      <Label title="Active projects" count="2 in the last 30 days · 1 quiet" />
      <ul className="hm-list" role="list">
        {rows.map((p) => (
          <li key={p.name}>
            <button type="button" className="hm-row hm-proj">
              <span className="hm-row-text">
                <span className="hm-row-name"><b>{p.name}</b>{p.working ? <span className="hm-live">{p.working} working</span> : null}{p.idle ? <span className="hm-idle">{p.idle} idle</span> : null}</span>
                <span className="hm-row-sub">{p.sub}{p.commit ? <em> · {p.commit}</em> : null}</span>
                <span className="hm-recency" aria-hidden><i style={{ width: `${p.fill}%` }} /></span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Todo() {
  return (
    <section className="hm-sec hm-todo" aria-label="To-do">
      <Label title="To-do" />
      <p className="hm-empty">Nothing open. Add the first item below (an empty list).</p>
    </section>
  );
}

// ---------------------------------------------------------------- Usage

interface SampleCard { id: string; name: string; mark?: Backend; plan?: string; state: string; tone: '' | 'warm' | 'hot'; headline: string; unit?: string; sub?: string; pace?: { text: string; tone: string }; rows: Array<{ name: string; left?: number; fig: string; when: string; tone?: string; stale?: boolean }>; note?: { tone: 'quiet' | 'ok' | 'warn' | 'error'; text: string }; stamp?: string }
const CARDS: SampleCard[] = [
  { id: 'a', name: 'Sample runtime', mark: 'claude', plan: 'Sample plan', state: 'ok', tone: '', headline: '82%', unit: 'left', sub: 'Weekly window · starts over in 3 d 4 h', rows: [{ name: '5-hour', left: 91, fig: '91% left', when: 'in 2 h 10 min' }, { name: 'Weekly', left: 82, fig: '82% left', when: 'in 3 d 4 h' }], note: { tone: 'ok', text: 'Read 2 min ago from the provider (sample).' } },
  { id: 'b', name: 'Second runtime', mark: 'codex', plan: 'Sample plan', state: 'ok', tone: 'hot', headline: '6%', unit: 'left', sub: '5-hour window · starts over in 48 min', pace: { text: 'At this pace it runs out before it starts over (estimate from 6 sample readings).', tone: 'warn' }, rows: [{ name: '5-hour', left: 6, fig: '6% left', when: 'in 48 min', tone: 'hot' }, { name: 'Weekly', left: 31, fig: '31% left', when: 'in 5 d', tone: 'warm' }] },
  { id: 'c', name: 'Third runtime', mark: 'antigravity', state: 'stale', tone: '', headline: '64%', unit: 'left', sub: 'Weekly window', rows: [{ name: 'Weekly', left: 64, fig: '64% left', when: '', stale: true }], note: { tone: 'warn', text: 'Last read 7 h ago: the figure may have moved since (a stale reading).' } },
  { id: 'd', name: 'Fourth runtime', mark: 'grok', state: 'off', tone: '', headline: 'Reading off', rows: [], note: { tone: 'quiet', text: 'Live usage is switched off for this sample runtime.' }, stamp: 'Not read yet' },
];

function UsageCard({ c }: { c: SampleCard }) {
  const figure = c.unit !== undefined;
  const note = c.note ? (
    <div className={`up-note ${c.note.tone}${figure ? '' : ' lead'}`} role={c.note.tone === 'warn' || c.note.tone === 'error' ? 'status' : 'note'}>
      {c.note.tone === 'warn' ? <Clock3 size={12} aria-hidden /> : <TriangleAlert size={12} aria-hidden />}
      <p>{c.note.text}</p>
    </div>
  ) : null;
  return (
    <li className={`up-card s-${c.state}${c.tone ? ` ${c.tone}` : ''}`}>
      <div className="up-card-top">
        <span className="up-who">{c.mark ? <ProviderMark p={c.mark} size={13} /> : <span className="up-mark-none" aria-hidden>{c.name.charAt(0)}</span>}<b>{c.name}</b></span>
        {c.plan ? <span className="up-plan">{c.plan}</span> : null}
      </div>
      <div className={`up-figure${figure ? '' : ' words'}`}>
        {figure ? <><b>{c.headline}</b><span>{c.unit}</span></> : <b>{c.state === 'off' ? <Power size={18} aria-hidden /> : null}{c.headline}</b>}
      </div>
      {c.sub ? <p className="up-sub">{c.sub.split(' · ').map((part, i) => <span key={i}>{i ? ' · ' : ''}<span className="up-keep">{part}</span></span>)}</p> : null}
      {!figure ? note : null}
      {c.pace ? <p className={`up-pace ${c.pace.tone}`}>{c.pace.text}</p> : null}
      {c.rows.length ? (
        <ul className="up-rows" role="list" aria-label={`${c.name}’s windows`}>
          {c.rows.map((w) => (
            <li key={w.name} className={`up-row${w.tone ? ` ${w.tone}` : ''}${w.stale ? ' stale' : ''}`}>
              <span className="up-row-name">{w.name}</span>
              <span className="up-bar" role="meter" aria-label={`${c.name}, ${w.name}: what is left`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={w.left}>{w.left !== undefined ? <i style={{ width: `${w.left}%` }} /> : null}</span>
              <span className="up-row-fig">{w.fig}</span>
              <span className="up-row-when">{w.when}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {figure ? note : null}
      {c.stamp ? <p className="up-stamp"><Clock3 size={12} aria-hidden /> {c.stamp}</p> : null}
    </li>
  );
}

const DAYS = ['Nov 14', 'Nov 15', 'Nov 16', 'Nov 17', 'Nov 18', 'Nov 19', 'Nov 20'];
/** Sample tokens per runtime per day, in thousands; the chart scales to the tallest day as the page does. */
const SERIES: Array<{ runtime: Backend; name: string; days: number[] }> = [
  { runtime: 'claude', name: 'Sample runtime', days: [420, 610, 180, 0, 720, 540, 380] },
  { runtime: 'codex', name: 'Second runtime', days: [160, 90, 240, 60, 210, 330, 120] },
  { runtime: 'antigravity', name: 'Third runtime', days: [0, 40, 80, 20, 0, 90, 60] },
  { runtime: 'grok', name: 'Fourth runtime', days: [30, 0, 20, 0, 60, 30, 10] },
  { runtime: 'local', name: 'Local sample', days: [50, 70, 0, 30, 40, 0, 90] },
];

function Activity() {
  const totals = DAYS.map((_, i) => SERIES.reduce((n, s) => n + s.days[i]!, 0));
  const max = Math.max(...totals);
  return (
    <section className="up-activity" aria-label="Activity">
      <header className="up-act-head">
        <div className="up-title">
          <h3>Activity</h3>
          <p>Tokens by runtime and day, as each runtime reported them (sample counts).</p>
        </div>
        <div className="up-range" role="radiogroup" aria-label="Range">
          {[7, 30, 90].map((r) => <button key={r} type="button" role="radio" aria-checked={r === 7} className={`up-range-key${r === 7 ? ' on' : ''}`}>{r} days</button>)}
        </div>
      </header>
      <p className="up-since"><CalendarRange size={13} aria-hidden /> Counted since Nov 14 for the sample runtimes.</p>
      <div className="up-chart-card">
        <ul className="up-legend" role="list" aria-label="Runtimes in the chart">
          {SERIES.map((s) => <li key={s.runtime}><i className={`up-swatch rt-${s.runtime}`} aria-hidden /> {s.name}</li>)}
          <li className="up-legend-max">Tallest day {(max / 1000).toFixed(1)}M</li>
        </ul>
        <div className="up-chart" role="img" aria-label="Sample tokens a day over the last 7 days">
          {DAYS.map((d, i) => (
            <div key={d} className="up-col">
              <div className="up-stack">
                {SERIES.filter((s) => s.days[i]).map((s) => <i key={s.runtime} className={`rt-${s.runtime}`} style={{ height: `${(s.days[i]! / max) * 100}%` }} />)}
              </div>
              <span className="up-col-day">{d}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="up-table-wrap">
        <table className="up-table ui-table">
          <thead><tr><th scope="col">Runtime</th><th scope="col">Turns</th><th scope="col">Read fresh</th><th scope="col">Total</th></tr></thead>
          <tbody>
            <tr>
              <th scope="row"><span className="up-rt"><ProviderMark p="claude" size={11} /><span><b>Sample runtime</b><em className="up-source sessions">from its own session files</em></span></span></th>
              <td>48</td><td>1.2M</td><td className="up-td-strong">2.9M</td>
            </tr>
            <tr className="none">
              <th scope="row"><span className="up-rt"><ProviderMark p="opencode" size={11} /><span><b>Fifth runtime</b><em className="up-source managed">from turns run here</em></span></span></th>
              <td>–</td><td colSpan={2} className="up-td-empty">No turn in the last 7 days.</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  );
}

function render({ narrow }: SceneProps) {
  return (
    <SceneRoot id="home" label="Home and Usage" narrow={narrow}>
      <Part title="Home · figures, threads, projects and an empty list">
        <div className="hm-stage ths-hm-stage">
          <div className="hm ths-hm" aria-label="Home (sample)">
            <Figures />
            <Threads />
            <div className="hm-body no-news ths-hm-body">
              <Projects />
              <Todo />
            </div>
          </div>
        </div>
      </Part>
      <Part title="Usage · healthy, near its limit, stale, switched off">
        <div className="up-page ths-up" data-cap={narrow ? 1 : 2}>
          <header className="up-head">
            <div className="up-title"><h2>Usage</h2><p>Each runtime’s limits as its provider reports them (sample figures).</p></div>
            <div className="up-read">
              <span role="status">Read 2 min ago</span>
              <button type="button" className="btn sm ghost up-refresh" aria-label="Refresh (sample)"><RefreshCw size={13} aria-hidden /> Refresh</button>
            </div>
          </header>
          <p className="up-banner" role="status"><TriangleAlert size={13} aria-hidden /> The latest read failed (sample). Showing the report from 7 h ago.</p>
          <ul className="up-grid" role="list" aria-label="Usage by runtime">
            {CARDS.map((c) => <UsageCard key={c.id} c={c} />)}
          </ul>
          <Activity />
        </div>
      </Part>
    </SceneRoot>
  );
}

export const homeScene: Scene = {
  id: 'home',
  label: 'Home and Usage',
  about: 'Home’s figures, thread cards and project rows; usage cards in each state and the token activity chart.',
  render,
};

import { Bug, ChevronDown, FileText, Lightbulb, Lock, MessageSquare, Paperclip, PencilLine, Sparkles } from 'lucide-react';
import { CERTAINTY_LABEL, ISSUE_STATUS_LABEL, PROVENANCE_LABEL, type IssuePriority, type IssueStatus, type IssueType, type MembershipCertainty, type ProvenanceClass } from '@shared/issues';
import { Part, SceneRoot } from './common';
import type { Scene, SceneProps } from './types';
import '../../../issues/issues.css';
import '../../../releases/releases.css';

/**
 * Issues and Releases (Theme Studio scene): a board by status with its cards (issues/Triage.tsx Board, TypeMark,
 * PriorityMark, StatusMark), one issue's detail (issues/IssueDetailView.tsx and DetailSections.tsx: labels, the next step,
 * Problem, Verification with its provenance, Evidence), and from Releases a planned version row, a build row with its
 * provenance and how sure each issue is in it, and a release-notes excerpt with its Draft and Finalized tags
 * (panels/ReleasesPanel.tsx, releases/Sections.tsx, releases/NotesEditor.tsx). Triage.tsx and Sections.tsx import modules
 * that are not presentational, so the marks are copied here with their markup unchanged.
 */

const TYPE_LABEL: Record<IssueType, string> = { bug: 'Bug', idea: 'Idea', improvement: 'Improvement', general: 'General' };
const PRIORITY_LABEL: Record<IssuePriority, string> = { none: 'No priority', low: 'Low', medium: 'Medium', high: 'High', urgent: 'Urgent' };
const TYPE_ICON: Record<IssueType, typeof Bug> = { bug: Bug, idea: Lightbulb, improvement: Sparkles, general: MessageSquare };

function TypeMark({ type }: { type: IssueType }) {
  const Icon = TYPE_ICON[type];
  return <span className={`is-type t-${type}`} title={TYPE_LABEL[type]}><Icon size={12} aria-hidden /><span className="is-type-word">{TYPE_LABEL[type]}</span></span>;
}
function PriorityMark({ priority }: { priority: IssuePriority }) {
  if (priority === 'none') return null;
  return <span className={`is-prio p-${priority}`} title={`Priority: ${PRIORITY_LABEL[priority]}`}><i aria-hidden className="is-prio-bars" />{PRIORITY_LABEL[priority]}</span>;
}
function StatusMark({ status }: { status: IssueStatus }) {
  return <span className={`is-status s-${status}`}>{ISSUE_STATUS_LABEL[status]}</span>;
}
const PROV: Record<ProvenanceClass, { mark: string; tone: string }> = { 'observed-check': { mark: '◆', tone: 'observed' }, 'owner-accepted': { mark: '●', tone: 'owner' }, 'agent-reported': { mark: '○', tone: 'agent' }, imported: { mark: '◇', tone: 'imported' } };
function ProvenanceTag({ p }: { p: ProvenanceClass }) {
  return <span className={`is-prov p-${PROV[p].tone}`}><span aria-hidden>{PROV[p].mark}</span> {PROVENANCE_LABEL[p]}</span>;
}
const CERT: Record<MembershipCertainty, { mark: string; tone: string }> = { confirmed: { mark: '◆', tone: 'ok' }, candidate: { mark: '◇', tone: 'warn' }, uncertain: { mark: '?', tone: 'warn' }, manual: { mark: '●', tone: 'owner' }, excluded: { mark: '×', tone: 'plain' } };
function CertaintyTag({ c }: { c: MembershipCertainty }) {
  return <span className={`rl-cert c-${c} t-${CERT[c].tone}`}><span aria-hidden>{CERT[c].mark}</span> {CERTAINTY_LABEL[c]}</span>;
}

interface Card { key: string; title: string; type: IssueType; priority: IssuePriority; status: IssueStatus; reported?: boolean; sel?: boolean; busy?: boolean }
const CARDS: Card[] = [
  { key: 'SAMPLE-12', title: 'Sample issue: a panel flickers on resize', type: 'bug', priority: 'high', status: 'inbox' },
  { key: 'SAMPLE-14', title: 'Sample idea: group tabs by project', type: 'idea', priority: 'low', status: 'inbox', busy: true },
  { key: 'SAMPLE-9', title: 'Sample improvement: a quieter empty state', type: 'improvement', priority: 'urgent', status: 'in-progress', reported: true, sel: true },
];
const COLUMNS: IssueStatus[] = ['inbox', 'in-progress', 'testing'];

function Board() {
  return (
    <div className="is-board" role="list" aria-label="Board by status (sample)">
      {COLUMNS.map((col) => {
        const cards = CARDS.filter((c) => c.status === col);
        return (
          <section key={col} role="listitem" className={`is-col s-${col}`} aria-label={`${ISSUE_STATUS_LABEL[col]}: ${cards.length}`}>
            <header className="is-col-head"><StatusMark status={col} /><span className="is-col-count">{cards.length}</span></header>
            <div className="is-col-body">
              {cards.map((i) => (
                <article key={i.key} className={`is-card${i.sel ? ' sel' : ''}${i.busy ? ' busy' : ''}`} aria-label={`${i.key} ${i.title}`}>
                  <button type="button" className="is-card-open">
                    <span className="is-row-key">{i.key}</span>
                    <span className="is-card-title">{i.title}</span>
                  </button>
                  <div className="is-card-meta">
                    <TypeMark type={i.type} />
                    <PriorityMark priority={i.priority} />
                    {i.reported ? <span className="is-attempt a-reported">Fix reported</span> : null}
                    <span className="grow" />
                    <label className="is-move">
                      <span className="sr-only">Move {i.key} to</span>
                      <select defaultValue="" disabled={i.busy} aria-label={`Move ${i.key} to another status`}>
                        <option value="">Move…</option>
                        {COLUMNS.filter((c) => c !== i.status).map((c) => <option key={c} value={c}>{ISSUE_STATUS_LABEL[c]}</option>)}
                      </select>
                      <ChevronDown size={11} aria-hidden />
                    </label>
                  </div>
                </article>
              ))}
              {!cards.length ? <p className="faint is-col-empty">None</p> : null}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function Detail() {
  return (
    <div className="is-detail ths-is-detail">
      <header className="is-d-head">
        <span className="is-d-key">SAMPLE-9</span>
        <h3 className="is-d-title">Sample improvement: a quieter empty state</h3>
        <span className="grow" />
      </header>
      <div className="is-d-scroll">
        <div className="is-d-meta">
          <label className="is-status-pick"><span className="sr-only">Status</span>
            <select defaultValue="in-progress" aria-label="Status: In progress. Change it">
              {(['inbox', 'backlog', 'ready', 'in-progress', 'blocked', 'testing', 'closed', 'cancelled'] as IssueStatus[]).map((s) => <option key={s} value={s}>{ISSUE_STATUS_LABEL[s]}</option>)}
            </select>
          </label>
          <TypeMark type="improvement" />
          <PriorityMark priority="urgent" />
          <span className="is-proj">Sample project</span>
        </div>
        <ul className="is-labels" aria-label="Where this issue stands">
          <li className="is-label t-ok">Verified by an observed check</li>
          <li className="is-label t-warn">Included in build: candidate</li>
          <li className="is-label t-bad">Sample check failed once</li>
          <li className="is-label t-plain">Linked to a sample task</li>
        </ul>
        <div className="is-next k-wait" role="note" aria-label="Next step">
          <span className="is-next-text">Next: accept the fix once the sample build is installed.</span>
          <span className="is-next-act"><button type="button" className="btn sm">Accept…</button></span>
        </div>
        <section className="is-sec" aria-label="Problem">
          <div className="is-sec-head"><h4>Problem</h4><button type="button" className="btn sm ghost"><PencilLine size={12} /> Edit</button></div>
          <p className="is-prose">The sample empty state shows one grey sentence in the corner of a large box.</p>
          <div className="is-ea">
            <div><span className="is-k">Expected</span><p className="is-prose">A centred mark, a title and the next step.</p></div>
            <div><span className="is-k">Actual</span><p className="is-prose">One sentence, top left.</p></div>
          </div>
        </section>
        <section className="is-sec" aria-label="Verification">
          <h4>Verification</h4>
          <p className="is-ver-state v-passed" role="status"><span className="is-ver-word">Passed</span>Verified by an observed check · <ProvenanceTag p="observed-check" /></p>
          <ul className="is-vers">
            <li className="is-ver"><ProvenanceTag p="observed-check" /><span className="is-ver-what">npm test (scope: sample) · passed · exit 0</span><span className="faint">Sample collector · 09:12</span></li>
            <li className="is-ver"><ProvenanceTag p="agent-reported" /><span className="is-ver-what">Manual look · passed</span><span className="faint">Agent A · 08:50</span></li>
            <li className="is-ver stale"><ProvenanceTag p="owner-accepted" /><span className="is-ver-what">Acceptance · passed</span><span className="is-flag f-stale">Stale: checked an earlier source</span><span className="faint">Sample owner · yesterday</span></li>
            <li className="is-ver failed"><ProvenanceTag p="imported" /><span className="is-ver-what">Imported report · failed · exit 1</span><span className="is-flag f-failed">Failed</span><span className="faint">Sample import · 2 days ago</span></li>
          </ul>
        </section>
        <section className="is-sec is-ev-sec" aria-label="Evidence">
          <div className="is-sec-head"><h4>Evidence <span className="faint">1</span></h4></div>
          <ul className="is-evidence">
            <li className="is-evi k-text-excerpt">
              <div className="is-evi-head">
                <FileText size={12} aria-hidden />
                <strong className="is-evi-name">sample-test-output.txt</strong>
                <span className="faint">text excerpt · Agent A · 09:12 · agent reported</span>
                <span className="grow" />
              </div>
            </li>
          </ul>
          <p className="faint is-drop-hint"><Paperclip size={11} aria-hidden /> Drop files or paste a screenshot anywhere on this issue.</p>
        </section>
      </div>
    </div>
  );
}

function Releases() {
  return (
    <div className="rl-panel ths-rl">
      <ul className="rl-list" aria-label="Planned versions (sample)">
        <li>
          <button type="button" className="rl-row">
            <span className="rl-row-key">0.9.0-sample</span>
            <span className="rl-vstate s-planning">Planning</span>
            <span className="rl-row-meta faint">1 build · 0 releases · updated 09:30</span>
          </button>
        </li>
      </ul>
      <ul className="rl-list" aria-label="Builds (sample)">
        <li>
          <button type="button" className="rl-row sel" aria-current="true">
            <span className="rl-row-key">sample-build-7</span>
            <span className="rl-prov p-observed">◆ Observed</span>
            <span className="rl-row-title">sample-branch at 1a2b3c4 · clean</span>
            <span className="rl-row-meta faint">3 issues (1 not confirmed) · built 09:20</span>
          </button>
        </li>
        <li>
          <button type="button" className="rl-row">
            <span className="rl-row-key">sample-build-6</span>
            <span className="rl-prov p-manual">◇ Recorded manually</span>
            <span className="rl-row-title">sample-branch · dirty</span>
            <span className="rl-row-meta faint">1 issue · built yesterday</span>
          </button>
        </li>
      </ul>
      <div className="rl-members">
        <ul className="rl-list" aria-label="Issues in sample-build-7">
          {(['confirmed', 'candidate', 'manual'] as MembershipCertainty[]).map((c, i) => (
            <li key={c} className={`rl-member c-${c}`}>
              <div className="rl-member-head"><span className="rl-key">SAMPLE-{9 + i}</span><CertaintyTag c={c} /><span className="faint">attempt 1</span><span className="grow" /></div>
              <p className="rl-member-why">{c === 'confirmed' ? 'Known from the build’s own commits (sample).' : c === 'candidate' ? 'A commit names it, but the fix is not confirmed (sample).' : 'Asserted by the owner (sample).'}</p>
            </li>
          ))}
        </ul>
      </div>
      <section className="is-sec rl-notes" aria-label="Release notes (sample)">
        <div className="is-sec-head"><h4>Release notes</h4></div>
        <div className="rl-export" role="group" aria-label="Notes revisions">
          <span className="rl-state s-draft"><FileText size={11} aria-hidden /> Draft</span>
          <span className="rl-state s-finalized"><Lock size={11} aria-hidden /> Finalized</span>
        </div>
        <ul className="rl-list rl-notes-items" aria-label="Notes items">
          <li className="rl-nitem on c-confirmed">
            <div className="rl-nitem-head"><span className="is-flag">Listed</span><span className="rl-key">SAMPLE-9</span><span className="rl-ncert c-confirmed">In the build (confirmed)</span></div>
            <p className="rl-nitem-text">Empty panels now say what is missing and offer the next step.</p>
            <div className="rl-nitem-foot"><span className="faint">in sample-build-7 · attempt 1 · the issue’s release note</span></div>
          </li>
          <li className="rl-nitem c-candidate">
            <div className="rl-nitem-head"><span className="is-flag f-stale">Not listed</span><span className="rl-key">SAMPLE-10</span><span className="rl-ncert c-candidate">Possibly in the build (candidate)</span></div>
            <p className="rl-nitem-text">Sample title standing in for a release note.</p>
            <div className="rl-nitem-foot"><span className="is-flag f-stale">No release note: its title stands in</span></div>
          </li>
        </ul>
      </section>
    </div>
  );
}

function render({ narrow }: SceneProps) {
  return (
    <SceneRoot id="issues" label="Issues and Releases" narrow={narrow}>
      <div className="is-panel is-boardview ths-is">
        <Part title="Board · a selected card, a card being moved, an empty column"><Board /></Part>
        <Part title="One issue · labels, next step, problem, verification with provenance, evidence"><Detail /></Part>
      </div>
      <Part title="Releases · a planned version, builds with their provenance, how sure each issue is, notes"><Releases /></Part>
    </SceneRoot>
  );
}

export const issuesScene: Scene = {
  id: 'issues',
  label: 'Issues and Releases',
  about: 'A board with status, type and priority marks, one issue’s detail, and release rows, certainty and notes.',
  render,
};

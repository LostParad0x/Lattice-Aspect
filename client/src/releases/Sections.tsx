import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { BuildRecord, IssueDetail, MembershipCertainty, RuntimeView, VersionView } from '@shared/issues';
import { LabelsRow } from '../issues/DetailSections';
import { bytes, statusLabel, when } from '../issues/view';
import {
  buildLabelOf, buildProvenance, CERTAINTY_MARK, certaintyWords, compareScope, installAttempts, instanceLine, instanceSource, membershipRows, membershipWhy,
  attemptTitle, outcomeWords, provenanceWords, receiptFacts, rollbackWords, sourceLine, STAGE_LABEL, type AttemptView, type Member, type ScopeRow,
} from './view';

/**
 * The Releases panel's sections, drawn from records (2026-11-20, package B2). Pure: tests render them from fixture records.
 * Certainty and provenance are said in words with their own marks, a manual fact always says it was recorded manually, an
 * unknown current state stays unknown with its last report dated, and exact hashes and receipts sit in expandable details.
 */

export function CertaintyTag({ c }: { c: MembershipCertainty }) {
  const m = CERTAINTY_MARK[c];
  return <span className={`rl-cert c-${c} t-${m.tone}`}><span aria-hidden>{m.mark}</span> {certaintyWords(c)}</span>;
}

/** A build's provenance, always visible: observed by the controller, or recorded manually (never dressed as observed). */
export function ProvenanceBadge({ build }: { build: Pick<BuildRecord, 'provenance' | 'recordedBy'> }) {
  return <span className={`rl-prov p-${build.provenance}`} title={buildProvenance(build)}>{build.provenance === 'observed' ? '◆ Observed' : `◇ ${provenanceWords(build.provenance)}`}</span>;
}

/** What a build holds: each issue attempt with its certainty and basis, reconcilable; excluded rows folded apart. */
export function MembershipList({ build, onIssue, onReconcile }: { build: Pick<BuildRecord, 'membership' | 'corrections' | 'label'>; onIssue?: (m: Member) => void; onReconcile?: (m: Member) => void }) {
  const { included, excluded } = membershipRows(build);
  const row = (m: Member) => (
    <li key={`${m.issueId}:${m.attemptId}`} className={`rl-member c-${m.certainty}`}>
      <div className="rl-member-head">
        {onIssue ? <button className="is-link rl-key" onClick={() => onIssue(m)} title="Open the issue">{m.issueKey || m.issueId}</button> : <span className="rl-key">{m.issueKey || m.issueId}</span>}
        <CertaintyTag c={m.certainty} />
        {m.attemptNumber ? <span className="faint">attempt {m.attemptNumber}</span> : null}
        {m.corrected ? <span className="is-flag">Reconciled</span> : null}
        <span className="grow" />
        {onReconcile && m.certainty !== 'confirmed' ? <button className="btn sm ghost" onClick={() => onReconcile(m)} aria-label={`Reconcile ${m.issueKey || m.issueId} in ${build.label}`}>Reconcile…</button> : null}
        {onReconcile && m.certainty === 'confirmed' ? <button className="btn sm ghost" onClick={() => onReconcile(m)} aria-label={`Correct ${m.issueKey || m.issueId} in ${build.label}`}>Correct…</button> : null}
      </div>
      <p className="rl-member-why">{membershipWhy(m)}</p>
    </li>
  );
  return (
    <div className="rl-members">
      {included.length ? <ul className="rl-list" aria-label={`Issues in ${build.label}`}>{included.map(row)}</ul> : <p className="faint">No issue attempt is recorded in this build.</p>}
      {excluded.length ? (
        <details className="is-more">
          <summary>{excluded.length} excluded (not in this build)</summary>
          <ul className="rl-list">{excluded.map(row)}</ul>
        </details>
      ) : null}
    </div>
  );
}

/** The build's exact identity: a summary line, then every hash, component, artifact and ancestry entry in a fold. */
export function BuildIdentity({ build }: { build: BuildRecord }) {
  return (
    <section className="is-sec" aria-labelledby="rl-id-h">
      <h4 id="rl-id-h">Identity</h4>
      <dl className="rl-dl">
        <dt>Source</dt><dd>{sourceLine(build)}</dd>
        <dt>Built</dt><dd>{when(build.builtAt)}</dd>
        <dt>How it is known</dt><dd>{buildProvenance(build)} · recorded {when(build.recordedAt)}</dd>
        {build.repository ? <><dt>Repository</dt><dd>{build.repository}</dd></> : null}
        <dt>Components</dt><dd>{build.components.length ? build.components.map((c) => `${c.name}${c.verified === false ? ' (unverified)' : ''}`).join(', ') : 'none recorded'}</dd>
        <dt>Artifacts</dt><dd>{build.artifacts.length ? `${build.artifacts.length} (${bytes(build.artifacts.reduce((n, a) => n + a.bytes, 0))})` : 'none recorded'}</dd>
      </dl>
      <details className="is-more is-exact">
        <summary>Exact version, files and checksums</summary>
        <dl>
          <div className="is-dl-row"><dt>Build id</dt><dd><code>{build.buildId}</code></dd></div>
          {build.source.commit ? <div className="is-dl-row"><dt>Source commit</dt><dd><code>{build.source.commit}</code></dd></div> : null}
          <div className="is-dl-row"><dt>Clean or dirty</dt><dd>{build.source.dirty === true ? 'Dirty (uncommitted changes in the source)' : build.source.dirty === false ? 'Clean' : 'Not recorded'}</dd></div>
          {build.source.fingerprint ? <div className="is-dl-row"><dt>Source ID</dt><dd><code>{build.source.fingerprint}</code></dd></div> : null}
          {build.previousBuildCommit ? <div className="is-dl-row"><dt>Previous build’s commit</dt><dd><code>{build.previousBuildCommit}</code></dd></div> : null}
          {build.components.map((c) => <div key={`c${c.name}`} className="is-dl-row"><dt>Component {c.name}</dt><dd><code>{c.identity ?? 'no identity'}</code>{c.verified === false ? ' · unverified' : c.verified ? ' · verified' : ''}</dd></div>)}
          {build.artifacts.map((a) => <div key={`a${a.name}${a.sha256}`} className="is-dl-row"><dt>{a.name}</dt><dd><code>sha256 {a.sha256}</code> · {bytes(a.bytes)}</dd></div>)}
          {build.ancestry.length ? <div className="is-dl-row"><dt>Ancestry</dt><dd>{build.ancestry.slice(0, 60).map((c) => <div key={c.sha}><code>{c.sha.slice(0, 12)}</code>{c.issueKeys.length ? ` · names ${c.issueKeys.join(', ')}` : ''}{c.reverts?.length ? ` · reverts ${c.reverts.map((r) => r.slice(0, 10)).join(', ')}` : ''}</div>)}{build.ancestry.length > 60 ? <div className="faint">and {build.ancestry.length - 60} more</div> : null}</dd></div> : null}
          <div className="is-dl-row"><dt>Recorded by</dt><dd>{build.recordedBy.label} ({build.recordedBy.kind}, via {build.recordedBy.via})</dd></div>
        </dl>
      </details>
    </section>
  );
}

/** The verification that applied to each included attempt when the build was taken in (a snapshot of that build's source). */
export function BuildVerification({ build }: { build: Pick<BuildRecord, 'verification' | 'membership'> }) {
  const keyOf = (issueId: string) => build.membership.find((m) => m.issueId === issueId)?.issueKey ?? issueId;
  return (
    <section className="is-sec" aria-labelledby="rl-ver-h">
      <h4 id="rl-ver-h">Verification for this build’s source</h4>
      <p className="faint rl-note">What applied to each included attempt when the build was taken in, kept as it was then.</p>
      {build.verification.length ? (
        <ul className="rl-list">
          {build.verification.map((v) => (
            <li key={`${v.issueId}:${v.attemptId}`} className={`rl-vrow v-${v.state}`}>
              <span className="rl-key">{keyOf(v.issueId)}</span>
              <span className={`is-ver-word rl-vword v-${v.state}`}>{v.state === 'passed' ? 'Passed' : v.state === 'failed' ? 'Failed' : v.state === 'stale' ? 'Stale' : 'Unverified'}</span>
              {v.provenance ? <span className="faint">{v.provenance === 'observed-check' ? 'observed check' : v.provenance === 'owner-accepted' ? 'owner accepted' : v.provenance === 'imported' ? 'imported report' : 'agent reported'}</span> : null}
            </li>
          ))}
        </ul>
      ) : <p className="faint">No verification was recorded for its attempts.</p>}
    </section>
  );
}

/** Every correction, appended and attributed, newest first. */
export function CorrectionsList({ build }: { build: Pick<BuildRecord, 'corrections' | 'membership'> }) {
  if (!build.corrections.length) return null;
  const keyOf = (issueId: string) => build.membership.find((m) => m.issueId === issueId)?.issueKey ?? issueId;
  return (
    <section className="is-sec" aria-labelledby="rl-cor-h">
      <h4 id="rl-cor-h">Corrections <span className="faint">{build.corrections.length}</span></h4>
      <ol className="rl-list" reversed>
        {[...build.corrections].reverse().map((c) => (
          <li key={c.id} className="rl-corr">
            <span className="rl-key">{keyOf(c.issueId)}</span> <CertaintyTag c={c.certainty} /> <span>{c.note}</span>
            <span className="faint"> · {c.by.label} · {when(c.at)}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** Each instance's current state against a build, or alone: the headline, its separate facts, where it came from. */
export function InstancesSection({ runtime, builds, focus, title = 'Running state' }: { runtime: Pick<RuntimeView, 'instances'>; builds: ReadonlyArray<Pick<BuildRecord, 'buildId' | 'label' | 'number'>>; focus?: Pick<BuildRecord, 'buildId' | 'label' | 'number'>; title?: string }) {
  return (
    <section className="is-sec" aria-labelledby="rl-inst-h">
      <h4 id="rl-inst-h">{title}</h4>
      {runtime.instances.length ? (
        <ul className="rl-list" aria-label="Instances">
          {runtime.instances.map((i) => {
            const line = instanceLine(i, builds, focus);
            return (
              <li key={i.instanceId} className={`rl-inst f-${i.freshness} t-${line.tone}`}>
                <div className="rl-inst-head">
                  <strong>{line.headline}</strong>
                  <span className={`is-flag rl-fresh ${i.current ? 'f-current' : 'f-unknown'}`}>{i.current ? 'Current' : i.freshness === 'none' ? 'Unknown' : 'Unknown now'}</span>
                </div>
                <ul className="rl-facts">{line.facts.map((f) => <li key={f}>{f}</li>)}</ul>
                <p className="faint rl-src">{instanceSource(i)}</p>
                {i.components.length ? (
                  <details className="is-more is-exact">
                    <summary>Components and identities</summary>
                    <dl>{i.components.map((c) => <div key={c.component} className="is-dl-row"><dt>{c.component}</dt><dd><code>{c.buildId ?? 'no identity'}</code> · {buildLabelOf(builds, c.buildId)} · {c.verified ? 'verified' : 'unverified'} · {provenanceWords(c.provenance).toLowerCase()} · {when(c.at)}</dd></div>)}</dl>
                  </details>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : <p className="faint">No instance or environment has reported anything for this project.</p>}
    </section>
  );
}

/** Install attempts per instance, newest first, each with its stages and outcome; a page at a time. */
export function AttemptsList({ receipts, builds, pageSize = 10, focusBuildId }: { receipts: RuntimeView['receipts']; builds: ReadonlyArray<Pick<BuildRecord, 'buildId' | 'label'>>; pageSize?: number; focusBuildId?: string }) {
  const all = installAttempts(receipts).filter((a) => !focusBuildId || a.expectedBuildId === focusBuildId || a.receipts.some((r) => r.observed?.buildId === focusBuildId));
  const [shown, setShown] = useState(pageSize);
  if (!all.length) return <p className="faint">{focusBuildId ? 'No install attempt names this build.' : 'No install attempt is recorded.'}</p>;
  return (
    <>
      <ul className="rl-list" aria-label="Install attempts">{all.slice(0, shown).map((a) => <AttemptRow key={a.key} a={a} builds={builds} />)}</ul>
      {all.length > shown ? <div className="is-more-row"><button className="btn sm" onClick={() => setShown(shown + pageSize)}>Show more ({shown} of {all.length})</button></div> : null}
    </>
  );
}

export function AttemptRow({ a, builds }: { a: AttemptView; builds: ReadonlyArray<Pick<BuildRecord, 'buildId' | 'label'>> }) {
  const [open, setOpen] = useState(false);
  const back = rollbackWords(a, builds);
  return (
    <li className={`rl-attempt o-${a.outcome}`}>
      <div className="rl-attempt-head">
        <button className="rl-fold" onClick={() => setOpen(!open)} aria-expanded={open} aria-label={`${open ? 'Hide' : 'Show'} the receipts of the ${attemptTitle(a, builds)} on ${a.instanceLabel}`}>{open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</button>
        <strong>{a.instanceLabel}</strong>
        <span>{attemptTitle(a, builds)}</span>
        <span className={`is-flag rl-outcome o-${a.refused ? 'refused' : a.outcome}`}>{outcomeWords(a)}</span>
        {a.legacy ? <><span className="is-flag">Health recovered</span><span className="is-flag f-stale">Identity unknown</span></> : null}
        {a.provenance.includes('manual') ? <span className="rl-prov p-manual">◇ Recorded manually</span> : null}
        <span className="faint">{a.environment ? `${a.environment} · ` : ''}{when(a.at)}</span>
      </div>
      <ol className="rl-stages" aria-label="Stages">
        {/* a refused rollback's one receipt is the controller's "failed" stage, said as what it was: refused, nothing changed */}
        {a.receipts.map((r) => { const word = a.refused && r.stage === 'failed' ? 'Refused' : STAGE_LABEL[r.stage]; return <li key={r.receiptId} className={`rl-stage s-${a.refused && r.stage === 'failed' ? 'refused' : r.stage} p-${r.provenance}`} title={`${word} · ${provenanceWords(r.provenance).toLowerCase()}`}>{word}{r.provenance !== 'observed' ? <span className="sr-only"> ({provenanceWords(r.provenance).toLowerCase()})</span> : null}</li>; })}
      </ol>
      {a.outcome === 'in-progress' && a.receipts.some((r) => r.stage === 'identity-confirmed' && r.provenance !== 'observed') ? <p className="rl-note faint">This was confirmed by hand, not checked by the app, so the install isn't confirmed.</p> : null}
      {back ? <p className="rl-note">{back}</p> : null}
      {open ? (
        <ul className="rl-receipts">
          {a.receipts.map((r) => (
            <li key={r.receiptId}>
              <strong>{STAGE_LABEL[r.stage]}</strong> <span>{receiptFacts(r, builds).join(' · ')}</span> <span className="faint">{when(r.at)}</span>
              {r.detail ? <p className="faint rl-detail">{r.detail}</p> : null}
              <details className="is-more is-exact"><summary>Receipt</summary><dl>
                <div className="is-dl-row"><dt>Receipt id</dt><dd><code>{r.receiptId}</code></dd></div>
                <div className="is-dl-row"><dt>Attempt</dt><dd><code>{r.attemptId}</code></dd></div>
                <div className="is-dl-row"><dt>Expected build</dt><dd><code>{r.expectedBuildId}</code></dd></div>
                {r.observed ? <div className="is-dl-row"><dt>Answered</dt><dd><code>{r.observed.buildId ?? 'null'}</code>{r.observed.stamp ? <> · stamp <code>{r.observed.stamp}</code></> : null}{r.observed.bootId ? <> · boot <code>{r.observed.bootId}</code></> : null}{r.observed.legacy ? ' · legacy' : ''}</dd></div> : null}
                <div className="is-dl-row"><dt>Recorded</dt><dd>{r.recordedBy.label} · {when(r.recordedAt)} · {provenanceWords(r.provenance).toLowerCase()}</dd></div>
              </dl></details>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/**
 * An issue's own labels about its fix, verification and builds (issueLabels, as the service applied them), without the
 * per-instance lines it ends with: those are said once, in the running state, not under every planned issue.
 */
export function StandsRow({ detail }: { detail: Pick<IssueDetail, 'labels' | 'availability'> }) {
  const instanceLines = detail.availability.instances.filter((i) => i.last).length;
  const labels = detail.labels.slice(0, Math.max(0, detail.labels.length - instanceLines));
  return labels.length ? <LabelsRow labels={labels} /> : <p className="faint rl-note">No fix reported and nothing verified yet.</p>;
}

/** Planned scope against actual builds, side by side; moving scope never changes a build, and the panel says so. */
export function ScopeCompare({ view, onIssue, detailFor, onExpand }: { view: Pick<VersionView, 'planned' | 'built' | 'version'>; onIssue?: (r: ScopeRow) => void; detailFor?: (issueId: string) => IssueDetail | undefined; onExpand?: (r: ScopeRow) => void }) {
  const cmp = compareScope(view);
  const col = (title: string, hint: string, rows: ScopeRow[], kind: 'built' | 'planned' | 'unplanned') => (
    <section className={`rl-col k-${kind}`} aria-label={title}>
      <h5>{title} <span className="faint">{rows.length}</span></h5>
      <p className="faint rl-note">{hint}</p>
      {rows.length ? (
        <ul className="rl-list">
          {rows.map((r) => {
            const d = detailFor?.(r.issueId);
            return (
              <li key={r.issueId} className="rl-scope">
                <div className="rl-scope-head">
                  {onIssue ? <button className="is-link rl-key" onClick={() => onIssue(r)}>{r.key}</button> : <span className="rl-key">{r.key}</span>}
                  {r.title ? <span className="rl-scope-title">{r.title}</span> : null}
                  {r.status ? <span className={`is-status s-${r.status} ic-s-${r.status}`}>{statusLabel(r.status)}</span> : null}
                </div>
                {r.builds.length ? <div className="rl-scope-builds">{r.builds.map((b) => <span key={b.label} className="rl-inb"><strong>{b.label}</strong> <CertaintyTag c={b.certainty} /></span>)}</div> : null}
                {kind === 'planned' && onExpand ? (d ? <StandsRow detail={d} /> : <button className="btn sm ghost" onClick={() => onExpand(r)} aria-label={`Where ${r.key} stands`}>Where it stands</button>) : null}
              </li>
            );
          })}
        </ul>
      ) : <p className="faint">None.</p>}
    </section>
  );
  return (
    <div className="rl-compare">
      <p className="rl-plain">Planned work is what {view.version.label} intends. Builds hold what was actually built. Moving planned work only changes the issues’ planned version: no build changes, and final notes stay as they are.</p>
      <div className="rl-cols">
        {col('Planned, not built', `Planned for ${view.version.label}; no build of this version holds it.`, cmp.plannedNotBuilt, 'planned')}
        {col('Built', 'Planned and held by a build of this version, with how sure each build is.', cmp.built, 'built')}
        {col('Built, not planned', 'Held by a build of this version without being planned for it.', cmp.builtNotPlanned, 'unplanned')}
      </div>
    </div>
  );
}

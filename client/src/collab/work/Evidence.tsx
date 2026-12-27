import type { CollabPersonView } from '@shared/collab/api';
import type { EvidenceView } from '@shared/collab/issues';
import { ActorLabel, dateWords } from '../knowledge/common';
import { IdChip } from '../ProjectsView';
import { EVIDENCE_WORDS, evidenceLine, hashWords, revisionWords } from './words';

/**
 * Evidence on the issue or artifact it belongs to (package P1; BRIEF 12): who recorded it and with which agent, on which
 * device, against which revision, with which check, its environment and outputs on demand. Each kind has its own mark,
 * word and edge, so a reported fix, a tested revision, a packaged artifact and observed installed behaviour never look the
 * same; and a tested revision says whether it is for the revision the fix is on now. Ordered as the project accepted them.
 */
export function EvidenceList({ evidence, people, artifactNames, empty }: { evidence: readonly EvidenceView[]; people: ReadonlyMap<string, CollabPersonView>; artifactNames?: ReadonlyMap<string, string>; empty: string }) {
  if (!evidence.length) return <p className="faint tiny">{empty}</p>;
  return <ol className="ckt-evidence" aria-label="Evidence">
    {[...evidence].sort((a, b) => a.order - b.order).map((ev) => <EvidenceRow key={ev.evidenceId} ev={ev} people={people} {...(artifactNames ? { artifactNames } : {})} />)}
  </ol>;
}

export function EvidenceRow({ ev, people, artifactNames }: { ev: EvidenceView; people: ReadonlyMap<string, CollabPersonView>; artifactNames?: ReadonlyMap<string, string> }) {
  const w = EVIDENCE_WORDS[ev.kind];
  const line = evidenceLine(ev);
  return <li className={`ckt-ev ev-${w.tone}`}>
    <p className="ckt-ev-head">
      <span className="ckt-ev-kind"><span className="ckt-ev-mark" aria-hidden>{w.mark}</span>{w.label}</span>
      {ev.check ? <span className={`ckt-ev-result ${ev.check.result}`}>{ev.check.result === 'passed' ? 'Passed' : 'Failed'}</span> : null}
      {ev.kind === 'tested-revision' && ev.current !== null ? <span className={ev.current ? 'ckt-ev-cur' : 'ckt-ev-old'}>{ev.current ? 'For the revision the fix is on now' : 'For an earlier revision: does not verify the fix as it is now'}</span> : null}
    </p>
    {line ? <p className="ckt-ev-line">{line}</p> : null}
    <p className="ckt-ev-who"><ActorLabel actor={ev.actor} people={people} /><span className="faint">ran on</span><IdChip id={ev.executionDevice} kind="device" /><span className="faint">· {revisionWords(ev)}</span></p>
    <details className="ckt-ev-more">
      <summary>Details</summary>
      <p className="faint tiny">{w.about}</p>
      <dl className="sy-dl">
        {ev.summary ? <><dt>Summary</dt><dd className="ckt-break">{ev.summary}</dd></> : null}
        {ev.check ? <><dt>Check</dt><dd><code className="ckt-break">{ev.check.command}</code>{ev.check.summary ? <div className="faint">{ev.check.summary}</div> : null}</dd></> : null}
        <dt>Revision</dt><dd>{revisionWords(ev)}</dd>
        {Object.keys(ev.environment).length ? <><dt>Environment</dt><dd>{Object.entries(ev.environment).map(([k, v]) => <div key={k}><code>{k}</code> {v}</div>)}</dd></> : null}
        {ev.outputs.length ? <><dt>Outputs</dt><dd>{ev.outputs.map((o) => <div key={`${o.artifactId}:${o.versionId}`}>{artifactNames?.get(o.artifactId) ?? 'An artifact'} <span className="faint">version {o.versionId.split(':').pop()?.slice(0, 8)}</span></div>)}</dd></> : null}
        {ev.build ? <><dt>Build</dt><dd>{ev.build.label || ev.build.buildId}{ev.build.artifactSha256 ? <span className="faint"> · {hashWords(ev.build.artifactSha256)}</span> : null}</dd></> : null}
        {ev.instance ? <><dt>Installed application</dt><dd>{ev.instance}</dd></> : null}
        {ev.causedBy ? <><dt>Caused by</dt><dd><code>{ev.causedBy.split(':').pop()?.slice(0, 10)}</code></dd></> : null}
        <dt>Recorded</dt><dd>{dateWords(ev.reportedAt)} <span className="faint">(the recorder’s clock. The order is the project’s)</span></dd>
      </dl>
    </details>
  </li>;
}

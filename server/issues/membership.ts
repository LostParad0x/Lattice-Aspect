import { deriveVerification, effectiveMembership, parseIssueKey, type BuildFact, type BuildMembership, type BuildRecord, type ChangeRef, type Issue, type MembershipCertainty, type ObservedCheck, type ResolutionAttempt } from '../../shared/issues.js';

/**
 * Build membership (2026-11-19; BUILD-RECORD "Records"): which issue attempts a build holds, worked out once, when the
 * build is taken in, from attempts reported at or before its build time, and stored against the attempt and the change.
 * Never worked out again from the issue table: corrections are appended to the build record.
 *
 * The rules, strongest first:
 * - an observed integration (the team's own record) whose commit is in the build's ancestry and not reverted: confirmed;
 *   one without a commit, checked file by file against the frozen tree's content ids when the build lists them (A3: the
 *   release controller's records/sources, with each text file's CRLF form too): confirmed when every file matches,
 *   uncertain when only some do (partial), and uncertain when none does (reverted, or changed again: differing bytes do
 *   not prove the fix is gone), excluded only when the previous build had it excluded; without content ids: candidate.
 * - a commit an attempt names that is in the ancestry: candidate (ancestry is a signal, not proof); reverted: uncertain.
 * - an attempt's source fingerprint equal to the build's: candidate.
 * - a commit message naming the issue's key: candidate for the attempt current at build time; reverted: uncertain.
 * - what the previous build held is carried when this build descends from it, the certainty kept unless a commit of it
 *   is reverted here (uncertain) or the previous build was dirty and the change was never committed (uncertain); a
 *   fingerprint match is never carried (it names one exact tree).
 * - several changes of one attempt that disagree (one present, one reverted or missing) make it uncertain: partial;
 *   when every change found is present, the strongest evidence among them decides.
 * A manual build (recorded by a person, not a collector) never confirms by itself: confirmed becomes candidate there.
 */

const RANK: Record<MembershipCertainty, number> = { confirmed: 4, manual: 4, candidate: 3, uncertain: 2, excluded: 1 };
const same = (a: string, b: string) => { const n = Math.min(a.length, b.length); return n >= 7 && a.slice(0, n).toLowerCase() === b.slice(0, n).toLowerCase(); };

interface Finding { certainty: MembershipCertainty; basis: BuildMembership['basis']; why: string; change?: ChangeRef }

export function computeMembership(input: {
  fact: BuildFact; observed: boolean; issues: readonly Issue[]; keyOf: (issue: Issue) => string; resolveKey: (key: string) => Issue | undefined;
  previous?: BuildRecord; checks?: readonly ObservedCheck[];
}): { membership: BuildMembership[]; verification: BuildRecord['verification'] } {
  const { fact } = input, builtAt = fact.builtAt;
  const ancestry = fact.ancestry;
  const inAncestry = (sha: string) => ancestry.some((c) => same(c.sha, sha)) || (!!fact.source.commit && same(fact.source.commit, sha));
  const revertedBy = (sha: string) => ancestry.find((c) => (c.reverts ?? []).some((r) => same(r, sha)));
  // the previous build's membership with its corrections, by issue and attempt (A3: a none-matching integration reads it)
  const prevMembership = new Map((input.previous ? effectiveMembership(input.previous) : []).map((m) => [`${m.issueId}/${m.attemptId}`, m]));
  const out = new Map<string, BuildMembership>();
  const put = (issue: Issue, attempt: ResolutionAttempt, findings: Finding[]) => {
    if (!findings.length) return;
    const present = findings.filter((f) => f.certainty === 'confirmed' || f.certainty === 'candidate');
    const absent = findings.filter((f) => f.certainty === 'uncertain' || f.certainty === 'excluded');
    let pick: Finding;
    if (present.length && absent.length) pick = { ...absent.find((f) => f.certainty === 'uncertain') ?? absent[0]!, certainty: 'uncertain', why: `Partly present: ${present.map((f) => f.why).join('; ')}; but ${absent.map((f) => f.why).join('; ')}.` };
    // every change present: the strongest evidence decides (an observed integration outweighs the commit that names it)
    else if (present.length) pick = present.find((f) => f.certainty === 'confirmed') ?? present[0]!;
    else pick = absent.sort((a, b) => RANK[b.certainty] - RANK[a.certainty])[0]!;
    if (!input.observed && pick.certainty === 'confirmed') pick = { ...pick, certainty: 'candidate', why: `${pick.why} (a manually recorded build confirms nothing by itself)` };
    const key = `${issue.id}/${attempt.id}`, prior = out.get(key);
    if (prior && RANK[prior.certainty] >= RANK[pick.certainty]) return;
    out.set(key, { issueId: issue.id, issueKey: input.keyOf(issue), attemptId: attempt.id, attemptNumber: attempt.number, ...(pick.change ? { change: pick.change } : {}), basis: pick.basis, certainty: pick.certainty, why: pick.why.slice(0, 600) });
  };

  for (const issue of input.issues) {
    for (const attempt of issue.attempts) {
      const reportedInTime = !!attempt.reportedAt && attempt.reportedAt <= builtAt;
      const findings: Finding[] = [];
      for (const change of attempt.changes) {
        if (change.kind === 'integration') {
          if (change.at > builtAt) continue;
          if (!change.observed && !reportedInTime) continue;
          const cap = (f: Finding): Finding => (change.observed || f.certainty !== 'confirmed' ? f : { ...f, certainty: 'candidate', why: `${f.why} (named in a report, not an observed integration)` });
          if (change.commit) {
            const rev = revertedBy(change.commit);
            if (!inAncestry(change.commit)) continue;
            findings.push(cap(rev ? { certainty: 'uncertain', basis: 'integration', why: `integration commit ${change.commit.slice(0, 10)} is reverted by ${rev.sha.slice(0, 10)}`, change } : { certainty: 'confirmed', basis: 'integration', why: `observed integration, commit ${change.commit.slice(0, 10)} in the build's ancestry`, change }));
          } else if (fact.sourceBlobs && change.files.length) {
            const blobs = fact.sourceBlobs, eol = fact.sourceBlobsEol ?? {};
            const has = (rel: string) => Object.prototype.hasOwnProperty.call(blobs, rel);
            // a file's content as the integration wrote it, or as a checkout that converts line endings holds it once committed
            const matches = change.files.filter((f) => (f.after === null ? !has(f.path) : has(f.path) && (blobs[f.path] === f.after || eol[f.path] === f.after))).length;
            // none matching proves only that those exact bytes are not there: a revert, or later edits on top of the fix (A3).
            // Excluded only when the build it descends from already had it excluded (the owner's reconciliation carries)
            const before = prevMembership.get(`${issue.id}/${attempt.id}`);
            findings.push(cap(matches === change.files.length
              ? { certainty: 'confirmed', basis: 'integration', why: `observed integration: all ${matches} file${matches === 1 ? '' : 's'} match the frozen source`, change }
              : matches ? { certainty: 'uncertain', basis: 'integration', why: `only ${matches} of ${change.files.length} integrated files match the frozen source`, change }
                : before?.certainty === 'excluded' ? { certainty: 'excluded', basis: 'integration', why: `none of the ${change.files.length} integrated files match the frozen source, and it was excluded from ${input.previous!.label}`, change }
                  : { certainty: 'uncertain', basis: 'integration', why: `none of the ${change.files.length} integrated files hold the integrated content in the frozen source${before ? ` (it was ${before.certainty} in ${input.previous!.label})` : ''}: reverted, or changed again since`, change }));
          } else findings.push(cap({ certainty: 'candidate', basis: 'integration', why: `integrated into the project at ${change.at} before the build; the build lists no file contents to confirm it`, change }));
        } else if (change.kind === 'commit') {
          if (!reportedInTime || !inAncestry(change.sha)) continue;
          const rev = revertedBy(change.sha);
          findings.push(rev ? { certainty: 'uncertain', basis: 'commit', why: `commit ${change.sha.slice(0, 10)} is reverted by ${rev.sha.slice(0, 10)}`, change } : { certainty: 'candidate', basis: 'commit', why: `commit ${change.sha.slice(0, 10)} is in the build's ancestry`, change });
        } else if (change.kind === 'fingerprint') {
          if (reportedInTime && fact.source.fingerprint && change.fingerprint === fact.source.fingerprint) findings.push({ certainty: 'candidate', basis: 'source-fingerprint', why: 'the attempt names the build\'s exact source fingerprint', change });
        }
      }
      if (reportedInTime && attempt.source?.fingerprint && fact.source.fingerprint && attempt.source.fingerprint === fact.source.fingerprint && !findings.some((f) => f.basis === 'source-fingerprint')) findings.push({ certainty: 'candidate', basis: 'source-fingerprint', why: 'the attempt\'s source fingerprint is the build\'s' });
      put(issue, attempt, findings);
    }
  }

  // commit messages naming an issue: a candidate for the attempt current when the build was made
  for (const commit of ancestry) for (const key of commit.issueKeys) {
    if (!parseIssueKey(key)) continue;
    const issue = input.resolveKey(key);
    if (!issue) continue;
    const attempt = [...issue.attempts].reverse().find((a) => a.startedAt <= builtAt);
    if (!attempt || out.has(`${issue.id}/${attempt.id}`)) continue;
    const rev = revertedBy(commit.sha);
    put(issue, attempt, [rev ? { certainty: 'uncertain', basis: 'commit', why: `commit ${commit.sha.slice(0, 10)} names ${key} but is reverted by ${rev.sha.slice(0, 10)}`, change: { kind: 'commit', sha: commit.sha } } : { certainty: 'candidate', basis: 'commit', why: `commit ${commit.sha.slice(0, 10)}'s message names ${key}`, change: { kind: 'commit', sha: commit.sha } }]);
  }

  // what the previous build held, carried when this build descends from it
  const prev = input.previous;
  if (prev && prev.source.commit && (inAncestry(prev.source.commit) || (fact.previousBuildCommit && same(fact.previousBuildCommit, prev.source.commit)))) {
    for (const m of effectiveMembership(prev)) {
      if (m.certainty === 'excluded' || m.certainty === 'uncertain') continue;
      // a fingerprint names that one exact tree: it says nothing about another build, even at the same commit
      if (m.basis === 'source-fingerprint') continue;
      const key = `${m.issueId}/${m.attemptId}`;
      if (out.has(key)) continue;
      const sha = m.change?.kind === 'commit' ? m.change.sha : m.change?.kind === 'integration' ? m.change.commit : undefined;
      const rev = sha ? revertedBy(sha) : undefined;
      let certainty: MembershipCertainty = m.certainty, why = `carried from ${prev.label}: ${m.why}`;
      if (rev) { certainty = 'uncertain'; why = `was in ${prev.label}, but ${sha!.slice(0, 10)} is reverted by ${rev.sha.slice(0, 10)}`; }
      else if (!sha && prev.source.dirty && certainty !== 'manual') { certainty = 'uncertain'; why = `was in ${prev.label}, which was built from uncommitted changes; this build may not hold them`; }
      if (!input.observed && certainty === 'confirmed') certainty = 'candidate';
      out.set(key, { ...m, certainty, why: why.slice(0, 600), carriedFrom: prev.buildId });
    }
  }

  const membership = [...out.values()];
  const verification = membership.map((m) => {
    const issue = input.issues.find((i) => i.id === m.issueId);
    if (!issue) return { issueId: m.issueId, attemptId: m.attemptId, state: 'unverified' as const };
    const v = deriveVerification({ ...issue, currentAttemptId: m.attemptId }, input.checks ?? []);
    return { issueId: m.issueId, attemptId: m.attemptId, state: v.state, ...(v.provenance ? { provenance: v.provenance } : {}) };
  });
  return { membership, verification };
}

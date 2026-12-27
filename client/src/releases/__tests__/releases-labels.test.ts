import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { deriveInstances, type BuildRecord, type InstallReceipt, type RuntimeObservation } from '@shared/issues';
import { AttemptsList, BuildIdentity, CorrectionsList, InstancesSection, MembershipList, ProvenanceBadge, ScopeCompare, StandsRow } from '../Sections';
import { installAttempts, instanceLine, membershipRows } from '../view';
import { build, COLLECTOR, detailOf, issue, observation, OWNER, ver } from '../../issues/__tests__/issues-fixtures';

/**
 * The Releases panel's labels from fixture records (assignment section 7; docs/issues/notes/B2.md "Tests"): certainty in
 * words with its own mark (confirmed, candidate, uncertain, manual, excluded), a manual build always says so, a stale or
 * offline target is unknown with its last report dated, a legacy target's health and unknown identity are two facts,
 * an instance on an older build is said against the build shown, and verified-but-not-built comes from the issue's labels.
 */

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el).replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const text = (h: string) => h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const NOW = Date.parse('2026-11-20T10:00:00.000Z');
const m = (issueId: string, key: string, certainty: BuildRecord['membership'][number]['certainty'], basis: BuildRecord['membership'][number]['basis'] = 'integration', why = 'its integration is in the frozen tree') => ({ issueId, issueKey: key, attemptId: `att_${issueId}`, attemptNumber: 1, basis, certainty, why });

describe('build membership: each certainty in its own words and mark', () => {
  const b105 = build('B105', 'bld_105_abcdef0123456789', [
    m('i1', 'AOS-1', 'confirmed'),
    m('i2', 'AOS-2', 'candidate', 'commit', 'a commit names AOS-2'),
    m('i3', 'AOS-3', 'uncertain', 'integration', 'a later commit reverts part of it'),
    m('i4', 'AOS-4', 'manual', 'manual', 'asserted when recorded'),
    m('i5', 'AOS-5', 'excluded', 'commit', 'reverted'),
  ]);
  it('confirmed, candidate, uncertain and manual are listed apart; excluded is folded away as not in the build', () => {
    const out = text(html(createElement(MembershipList, { build: b105, onReconcile: () => undefined })));
    expect(out).toContain('AOS-1 ◆ Confirmed');
    expect(out).toContain('AOS-2 ◇ Candidate');
    expect(out).toContain('AOS-3 ? Uncertain');
    expect(out).toContain('AOS-4 ● Asserted manually');
    expect(out).toContain('Known from a commit in the build’s ancestry: a commit names AOS-2');
    expect(out).toContain('1 excluded (not in this build)');
    // the uncertain and candidate rows offer reconciliation; the confirmed one offers a correction
    const raw = html(createElement(MembershipList, { build: b105, onReconcile: () => undefined }));
    expect(raw).toContain('aria-label="Reconcile AOS-3 in B105"');
    expect(raw).toContain('aria-label="Reconcile AOS-2 in B105"');
    expect(raw).toContain('aria-label="Correct AOS-1 in B105"');
    expect(membershipRows(b105).included.map((x) => x.certainty)).toEqual(['confirmed', 'manual', 'candidate', 'uncertain']);
  });

  it('the owner’s reconciliation is appended, attributed and shown as manual, never as confirmed', () => {
    const reconciled: BuildRecord = { ...b105, corrections: [{ id: 'cor_1', issueId: 'i3', attemptId: 'att_i3', certainty: 'manual', basis: 'manual', note: 'The revert was undone by 7b2c', by: OWNER, at: '2026-11-20T09:00:00.000Z' }] };
    const out = text(html(createElement(MembershipList, { build: reconciled })));
    expect(out).toContain('AOS-3 ● Asserted manually');
    expect(out).toContain('Reconciled');
    expect(out).toContain('Corrected by Robin');
    expect(out).toContain('The revert was undone by 7b2c');
    expect(out).not.toMatch(/AOS-3 ◆ Confirmed/);
    // the original membership is still on the record; the correction is listed with who and when
    expect(reconciled.membership.find((x) => x.issueId === 'i3')!.certainty).toBe('uncertain');
    expect(text(html(createElement(CorrectionsList, { build: reconciled })))).toContain('AOS-3 ● Asserted manually The revert was undone by 7b2c · Robin');
  });

  it('a manually recorded build says "Recorded manually", never "Observed"; hashes sit in the expandable section', () => {
    const manual: BuildRecord = { ...build('B7', 'lodestone-2026-11-20-a'), projectId: 'lodestone', provenance: 'manual', recordedBy: OWNER, artifacts: [{ name: 'lodestone-win64.zip', sha256: 'f'.repeat(64), bytes: 2048 }], source: { commit: 'c3d4e5f6a7b8', dirty: true, fingerprint: 'fp:0123456789abcdef' } };
    expect(text(html(createElement(ProvenanceBadge, { build: manual })))).toContain('◇ Recorded manually');
    expect(text(html(createElement(ProvenanceBadge, { build: build('B105', 'bld_105_abcdef0123456789') })))).toContain('◆ Observed');
    const id = html(createElement(BuildIdentity, { build: manual }));
    expect(text(id)).toContain('Recorded manually by Robin');
    expect(text(id)).toContain('with uncommitted changes');
    expect(id).toMatch(/<details class="is-more is-exact"><summary>Exact version, files and checksums<\/summary>[\s\S]*sha256 f{64}/);
  });
});

describe('running state against a build', () => {
  const b104 = build('B104', 'bld_104_0123456789abcdef', [], '2026-11-19T09:00:00.000Z');
  const b105 = build('B105', 'bld_105_abcdef0123456789', [m('iss_142', 'AOS-142', 'confirmed')], '2026-11-20T08:00:00.000Z');
  const builds = [b105, b104];

  it('built but the instance is on an older build: "This instance reports B104", an older build than B105', () => {
    const [inst] = deriveInstances([], [observation('bld_104_0123456789abcdef', '2026-11-20T09:55:00.000Z')], NOW);
    const line = instanceLine(inst!, builds, b105);
    expect(line.headline).toBe('This instance reports B104');
    expect(line.relation).toBe('older');
    expect(line.facts).toContain('That is an older build than B105: B105 is not running there.');
    const out = text(html(createElement(InstancesSection, { runtime: { instances: [inst!] }, builds, focus: b105 })));
    expect(out).toContain('This instance reports B104');
    expect(out).toContain('Current');
  });

  it('a stale or offline target is unknown, with its last report dated: "This instance last reported B104"', () => {
    const [inst] = deriveInstances([], [observation('bld_104_0123456789abcdef', '2026-11-20T08:00:00.000Z')], NOW);
    expect(inst!.freshness).toBe('stale');
    const line = instanceLine(inst!, builds, b105);
    expect(line.headline).toBe('This instance last reported B104');
    expect(line.facts.some((f) => f.startsWith('At '))).toBe(true);
    expect(line.facts).toContain('That report is older than 15 minutes: the current state is unknown (stale or offline).');
    expect(line.facts).toContain('Whether it runs B105 is unknown.');
    expect(text(html(createElement(InstancesSection, { runtime: { instances: [inst!] }, builds })))).toContain('Unknown now');
  });

  it('a manual observation is the dated last report, said as recorded manually, never as what runs now', () => {
    const manual: RuntimeObservation = observation('bld_105_abcdef0123456789', '2026-11-20T09:58:00.000Z', { source: 'manual', provenance: 'manual', recordedBy: OWNER, identity: { buildId: 'bld_105_abcdef0123456789', verified: false } });
    const [inst] = deriveInstances([], [manual], NOW);
    expect(inst!.current).toBeUndefined();
    const line = instanceLine(inst!, builds, b105);
    expect(line.headline).toBe('This instance last reported B105');
    expect(line.facts).toContain('Recorded manually, not observed: it does not say what runs there now.');
  });

  it('a legacy target: "health recovered" and "identity unknown" are two separate facts, never a build label', () => {
    const r = (stage: InstallReceipt['stage'], at: string, observed?: InstallReceipt['observed']): InstallReceipt => ({ receiptId: `rc_${stage}`, projectId: 'agentic-os', attemptId: 'ia_1', stage, instance: { id: 'this-pc', label: 'This instance' }, expectedBuildId: 'bld_105_abcdef0123456789', ...(observed ? { observed } : {}), at, recordedAt: at, provenance: 'observed', recordedBy: COLLECTOR });
    const receipts = [r('install-delivered', '2026-11-20T09:50:00.000Z'), r('restart-attempted', '2026-11-20T09:51:00.000Z'), r('failed', '2026-11-20T09:52:00.000Z'), r('rolled-back', '2026-11-20T09:53:00.000Z', { buildId: null, legacy: true })];
    const [inst] = deriveInstances(receipts, [], NOW);
    const line = instanceLine(inst!, builds, b105);
    expect(line.headline).toBe('This instance last reported a build from before exact identity');
    expect(line.facts).toContain('Health recovered.');
    expect(line.facts).toContain('Identity unknown: the build there predates exact identity reporting.');
    const [a] = installAttempts(receipts);
    expect(a!.outcome).toBe('rolled-back');
    const out = text(html(createElement(AttemptsList, { receipts, builds })));
    expect(out).toContain('install of B105');
    expect(out).toContain('Rolled back');
    expect(out).toContain('Health recovered');
    expect(out).toContain('Identity unknown');
    expect(out).toContain('Install delivered Restart attempted Failed Rolled back');
    // the rollback changes what runs there; B105 keeps its history
    expect(out).toContain('B105 keeps its contents and history; only what runs there changed.');
  });

  it('a rollback or restore by hand is said as one, a refused rollback says nothing changed, and an install\'s return names what came back', () => {
    // package G's rehearsal (2026-11-20): a rollback by hand names the build it PUT BACK, so "install of B104, rolled back"
    // and "B104 keeps its contents" said the opposite of what happened, and a refusal read as a failed install
    const rc = (attemptId: string, stage: InstallReceipt['stage'], at: string, expected: string, detail: string, observed?: InstallReceipt['observed']): InstallReceipt => ({ receiptId: `rc_${attemptId}_${stage}_${at}`, projectId: 'agentic-os', attemptId, stage, instance: { id: 'this-pc', label: 'desktop-local' }, expectedBuildId: expected, ...(observed ? { observed } : {}), at, detail, recordedAt: at, provenance: 'observed', recordedBy: COLLECTOR });
    const B104 = 'bld_104_0123456789abcdef', B105 = 'bld_105_abcdef0123456789';
    const byHand = [rc('ia_rb', 'rolled-back', '2026-11-20T09:40:00.000Z', B104, 'rollback; the build replaced, bld_105_abcd…, is kept in the restore point; snapshot 20261120-080657-pre-install; restore point 20261120-094000-rollback-restore-point')];
    const refused = [rc('ia_rf', 'failed', '2026-11-20T09:45:00.000Z', B104, 'rollback; refused before anything changed: issues is at version 2 and needs a reader of 2 or later; the target build reads 1.; snapshot 20261120-080657-pre-install')];
    const restore = [rc('ia_rs', 'install-delivered', '2026-11-20T09:50:00.000Z', B105, 'restore; restore point 20261120-094000-rollback-restore-point')];
    const returned = [
      rc('ia_in', 'artifact-produced', '2026-11-20T09:30:00.000Z', B105, 'install-restart (install)'),
      rc('ia_in', 'install-delivered', '2026-11-20T09:30:01.000Z', B105, 'install-restart (install)'),
      rc('ia_in', 'restart-attempted', '2026-11-20T09:30:02.000Z', B105, 'install-restart (install)'),
      rc('ia_in', 'failed', '2026-11-20T09:31:02.000Z', B105, 'install-restart (install); health no-answer; it did not answer /api/health within 60 s of being opened'),
      rc('ia_in', 'rolled-back', '2026-11-20T09:31:10.000Z', B104, 'install-restart (rollback); snapshot 20261120-093000-pre-install'),
      rc('ia_in', 'restart-attempted', '2026-11-20T09:31:11.000Z', B104, 'install-restart (rollback)'),
      rc('ia_in', 'health-observed', '2026-11-20T09:31:12.000Z', B104, 'install-restart (rollback); identity matched', { buildId: B104 }),
      rc('ia_in', 'identity-confirmed', '2026-11-20T09:31:12.100Z', B104, 'install-restart (rollback); identity matched', { buildId: B104 }),
    ];
    const attempts = installAttempts([...byHand, ...refused, ...restore, ...returned]);
    expect(Object.fromEntries(attempts.map((a) => [a.attemptId, [a.kind, a.outcome, a.refused]]))).toEqual({ ia_rb: ['rollback', 'rolled-back', false], ia_rf: ['rollback', 'failed', true], ia_rs: ['restore', 'in-progress', false], ia_in: ['install', 'rolled-back', false] });
    const out = text(html(createElement(AttemptsList, { receipts: [...byHand, ...refused, ...restore, ...returned], builds })));
    expect(out).toContain('desktop-local rollback to B104 Rolled back');
    expect(out).toContain('Rolled back by hand to B104. The build it replaced keeps its contents and history; until desktop-local reports again, what runs there is not confirmed.');
    expect(out).toContain('desktop-local rollback to B104 Refused; nothing changed');
    expect(out).toContain('desktop-local restore of B105 Not confirmed');
    expect(out).toContain('desktop-local install of B105 Rolled back');
    expect(out).toContain('Rolled back: desktop-local reported B104 after the return. B105 keeps its contents and history; only what runs there changed.');
    expect(out).not.toContain('install of B104');
    expect(out).not.toContain('B104 keeps its contents');
    // the refusal is no red failure: its flag carries no failed class
    expect(html(createElement(AttemptsList, { receipts: refused, builds }))).toContain('rl-outcome o-refused');
    expect(html(createElement(AttemptsList, { receipts: refused, builds }))).toMatch(/<li class="rl-stage s-refused p-observed"[^>]*>Refused</);
  });

  it('an install is confirmed only by the expected identity, observed', () => {
    const at = '2026-11-20T09:59:00.000Z';
    const ok: InstallReceipt = { receiptId: 'rc_ok', projectId: 'agentic-os', attemptId: 'ia_2', stage: 'identity-confirmed', instance: { id: 'this-pc', label: 'This instance' }, expectedBuildId: 'bld_105_abcdef0123456789', observed: { buildId: 'bld_105_abcdef0123456789' }, at, recordedAt: at, provenance: 'observed', recordedBy: COLLECTOR };
    expect(installAttempts([ok])[0]!.outcome).toBe('confirmed');
    const recorded: InstallReceipt = { ...ok, receiptId: 'rc_manual', attemptId: 'ia_3', provenance: 'manual', recordedBy: OWNER };
    expect(installAttempts([recorded])[0]!.outcome).toBe('in-progress');
    expect(text(html(createElement(AttemptsList, { receipts: [recorded], builds })))).toContain('◇ Recorded manually');
  });
});

describe('verified but not built', () => {
  it('a planned issue no build holds shows the issue’s own labels, read when asked: "Verified, waiting for a build"', () => {
    const accepted = detailOf(issue({ verifications: [ver({ kind: 'acceptance', method: 'Accepted by the owner', scope: 'At 3440', provenance: 'owner-accepted', performer: OWNER })] }));
    expect(accepted.labels).toContain('Verified, waiting for a build');
    const view = { version: { id: 'ver_1', projectId: 'agentic-os', label: '0.3.0', notesDraft: '', state: 'planning' as const, createdAt: '', updatedAt: '', createdBy: OWNER, revision: 1 }, planned: [{ id: 'iss_142', projectId: 'agentic-os', projectName: 'Lattice Aspect', key: 'AOS-142', number: 142, title: 'Panel loses its filter', type: 'bug' as const, priority: 'high' as const, labels: [], status: 'testing' as const, teamIds: [], owners: [], archived: false, createdAt: '', updatedAt: '', revision: 5, evidence: 0 }], built: [] };
    const before = text(html(createElement(ScopeCompare, { view, onExpand: () => undefined, detailFor: () => undefined })));
    expect(before).toContain('Planned, not built 1');
    expect(before).toContain('Where it stands');
    const after = text(html(createElement(ScopeCompare, { view, onExpand: () => undefined, detailFor: (id: string) => (id === 'iss_142' ? accepted : undefined) })));
    expect(after).toContain('Verified, waiting for a build');
    expect(after).toContain('Moving planned work only changes the issues’ planned version: no build changes');
    // the per-instance lines issueLabels ends with are said once in the running state, not under each planned issue
    const withInstance = detailOf(issue({ verifications: [ver({ kind: 'acceptance', method: 'Accepted by the owner', scope: 'At 3440', provenance: 'owner-accepted', performer: OWNER })] }), [], [observation('bld_104_0123456789abcdef', '2026-11-19T09:00:00.000Z')]);
    expect(withInstance.labels.at(-1)).toContain('This instance last reported');
    const rows = text(html(createElement(StandsRow, { detail: withInstance })));
    expect(rows).toContain('Verified, waiting for a build');
    expect(rows).not.toContain('This instance last reported');
  });
});

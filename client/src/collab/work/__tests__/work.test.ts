import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Package P1's artifacts and issues tabs and evidence, with the routes stood in at the request boundary: what each change
 * sends (the approval token, the revision it was made against, never a local path beyond the project-relative one), how a
 * stale edit is answered (the issue as it is now, beside the person's change), the closing rule and what it says is
 * missing, and what each view shows: missing, on demand and damaged told apart; the four kinds of evidence never alike;
 * status, type and priority in the Issues board's colours with their words. Node, no DOM: views render as markup.
 */
const h = vi.hoisted(() => ({ calls: [] as Array<{ method: string; url: string; body: unknown; headers?: Record<string, string> }>, answers: [] as Array<(c: { method: string; url: string; body: unknown }) => unknown> }));
vi.mock('../../../api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../../api');
  return {
    ...actual,
    approvalToken: async () => 'tok-1',
    request: async (method: string, url: string, body?: unknown, headers?: Record<string, string>) => {
      const c = { method, url, body, ...(headers ? { headers } : {}) };
      h.calls.push(c);
      const next = h.answers.shift();
      if (!next) throw new Error(`no stand-in answer for ${method} ${url}`);
      return next(c);
    },
  };
});

import fs from 'node:fs';
import path from 'node:path';
import type { ArtifactSummary, ArtifactVersionView, ArtifactView } from '@shared/collab/artifacts';
import type { EvidenceView, SharedIssueSummary, SharedIssueView } from '@shared/collab/issues';
import { ISSUE_PRIORITIES, ISSUE_STATUSES, ISSUE_TYPES } from '@shared/issues';
import { workApi } from '../api';
import { ArtifactList, Reservation, VersionRow } from '../ArtifactsTab';
import { EvidenceList } from '../Evidence';
import { IssueDetail, IssueList, PriorityChip, StatusChip, StatusCard, TypeChip, VerifyForm, changedFields } from '../IssuesTab';
import {
  ATTEMPT_STATE_WORDS, AVAILABILITY_WORDS, EVIDENCE_WORDS, POLICY_WORDS, VERSION_STATE_WORDS, VOCABULARIES, bytesWords, closeCheck, nextStatuses, progressWords, reservationWords, siblingsOf, transferCodeWords,
} from '../words';
import { WORK_TABS } from '..';
import { ADA, DEV, DEV2, ME, PROJECT, actor, agentActor, me, rid } from '../../knowledge/__tests__/fixtures';

const reply = (v: unknown) => () => v;
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const noop = () => undefined;
const HASH = 'a'.repeat(64);

const version = (o: Partial<ArtifactVersionView> = {}): ArtifactVersionView => ({ versionId: rid(30), base: null, hash: HASH, length: 5 * 1024 * 1024, mediaType: 'image/png', note: 'First cut', author: actor(), state: 'head', acceptedBy: null, availability: 'available', at: 1_700_000_000_000, ...o });
function artifact(o: Partial<ArtifactView> = {}): ArtifactView {
  const v1 = version({ versionId: rid(30), state: 'accepted' });
  const v2 = version({ versionId: rid(31), base: rid(30), state: 'head', note: 'Brighter', author: actor(ADA, DEV2), acceptedBy: ADA });
  const p = version({ versionId: rid(32), base: rid(30), state: 'proposal', note: 'Darker', availability: 'on-demand' });
  return { artifactId: rid(30), scopeId: 'project', path: 'art/cover.png', name: 'cover.png', kind: 'file', onDemand: false, headId: rid(31), versions: [v1, v2, p], proposals: 1, reservation: null, comments: 2, createdBy: actor(), at: 1, revision: 6, ...o };
}
const summary = (o: Partial<ArtifactSummary> = {}): ArtifactSummary => {
  const { versions, ...rest } = artifact();
  return { ...rest, head: versions[1]!, ...o };
};
function issue(o: Partial<SharedIssueView> = {}): SharedIssueView {
  return {
    issueId: rid(40), scopeId: 'project', title: 'Export drops the last tile', description: 'The 3440 export loses its last column.', type: 'bug', priority: 'high', status: 'testing', resolution: null, duplicateOf: null,
    criteria: ['The last column is in the export', 'No new warnings'], owners: [{ kind: 'person', personId: ADA }, { kind: 'agent', agent: { personId: ADA, deviceId: DEV2, localAgentId: 'builder-1' } }],
    dependsOn: [rid(41)], links: [{ type: 'artifact', id: rid(30), versionId: rid(32) }, { type: 'decision', id: rid(9) }], policy: 'check',
    attempts: [{ attemptId: rid(50), number: 1, taskId: rid(20), executor: agentActor(), state: 'reported', reason: 'Assigned by Ada', changes: [{ kind: 'commit', sha: 'abcdef1234', summary: 'Keep the last column' }], source: { commit: 'abcdef1234', dirty: false }, sourceHistory: [], summary: 'Fixed the off-by-one.', reportedBy: agentActor() }],
    currentAttemptId: rid(50), verifications: [], verification: { state: 'unverified', kind: null, label: 'Not verified' },
    history: [{ from: 'in-progress', to: 'testing', by: agentActor(), reason: 'Fix reported' }], evidence: 2, createdBy: actor(ADA, DEV2), at: 1, revision: 12, local: null, ...o,
  };
}
const issueSummary = (o: Partial<SharedIssueSummary> = {}): SharedIssueSummary => {
  const { description: _d, attempts: _a, verifications: _v, history: _h, ...rest } = issue();
  return { ...rest, ...o };
};
function evidence(o: Partial<EvidenceView> = {}): EvidenceView {
  return {
    evidenceId: rid(60), kind: 'tested-revision', scopeId: 'project', issueId: rid(40), attemptId: rid(50), actor: agentActor(), executionDevice: DEV2, source: { commit: 'abcdef1234' }, document: null,
    check: { command: 'npx vitest run export', exitCode: 0, result: 'passed', summary: '12 passed' }, environment: { os: 'Windows 11', node: '26.12.1' }, outputs: [], build: null, instance: null, receiptKey: null, causedBy: null,
    summary: '', reportedAt: 2, order: 2, current: true, ...o,
  };
}

beforeEach(() => { h.calls.length = 0; h.answers.length = 0; });
afterEach(() => { expect(h.answers.length, 'every stand-in answer was used').toBe(0); });

describe('every word table covers its whole vocabulary', () => {
  it('availability, version states, artifact kinds, evidence kinds, policies, attempt states', () => {
    expect(Object.keys(AVAILABILITY_WORDS).sort()).toEqual([...VOCABULARIES.AVAILABILITY].sort());
    expect(Object.keys(VERSION_STATE_WORDS).sort()).toEqual([...VOCABULARIES.VERSION_STATES].sort());
    expect(Object.keys(EVIDENCE_WORDS).sort()).toEqual([...VOCABULARIES.EVIDENCE_KINDS].sort());
    expect(Object.keys(POLICY_WORDS).sort()).toEqual([...VOCABULARIES.VERIFICATION_POLICIES].sort());
    expect(Object.keys(ATTEMPT_STATE_WORDS).sort()).toEqual(['failed', 'open', 'reported', 'superseded']);
    expect(VERSION_STATE_WORDS.proposal.label).toMatch(/not accepted/);
  });

  it('missing, on demand and damaged are three different things, in words and in tone', () => {
    const [m, o, c] = [AVAILABILITY_WORDS.missing, AVAILABILITY_WORDS['on-demand'], AVAILABILITY_WORDS.corrupt];
    expect(new Set([m.label, o.label, c.label]).size).toBe(3);
    expect(new Set([m.tone, o.tone, c.tone]).size).toBe(3);
    expect(m.about).toMatch(/has not sent it/);
    expect(o.about).toMatch(/not fetched to every member/);
    expect(c.about).toMatch(/never used or shown as available/);
  });

  it('the four kinds of evidence never look the same: each its own mark, word and edge', () => {
    const kinds = Object.values(EVIDENCE_WORDS);
    expect(new Set(kinds.map((k) => k.mark)).size).toBe(4);
    expect(new Set(kinds.map((k) => k.label)).size).toBe(4);
    expect(new Set(kinds.map((k) => k.tone)).size).toBe(4);
    expect(EVIDENCE_WORDS['reported-fix'].about).toMatch(/not a check/);
    const css = fs.readFileSync(path.resolve(__dirname, '../../knowledge/collab-tabs.css'), 'utf8');
    for (const t of ['claim', 'check', 'build', 'observed']) expect(css).toContain(`.ckt-ev.ev-${t}`);
  });

  it('sizes, progress, transfer codes and the registry entries', () => {
    expect(bytesWords(512)).toBe('512 B');
    expect(bytesWords(5 * 1024 * 1024)).toBe('5.00 MB');
    expect(progressWords({ received: 1024 * 1024, total: 4 * 1024 * 1024 })).toBe('1.00 MB of 4.00 MB (25%)');
    expect(transferCodeWords('cut')).toMatch(/resumes/);
    expect(transferCodeWords(null)).toBeNull();
    expect(WORK_TABS.map((t) => t.id)).toEqual(['artifacts', 'issues']);
  });
});

describe('what each change sends', () => {
  it('a new artifact names only a project-relative path; the folder is the service’s', async () => {
    h.answers.push(reply({ ok: true, artifactId: rid(30), versionId: rid(30), commandKey: 'k', durability: 'sent', code: null }));
    await workApi.createArtifact(PROJECT, { scopeId: 'project', path: 'art/cover.png', kind: 'file', note: '', requestKey: 'key-12345678' });
    expect(h.calls[0]).toMatchObject({ method: 'POST', url: `/api/collab/projects/${PROJECT}/artifacts`, headers: { 'x-agentic-os-approval': 'tok-1' } });
    expect(h.calls[0]!.body).toEqual({ scopeId: 'project', path: 'art/cover.png', kind: 'file', note: '', requestKey: 'key-12345678' });
    expect(Object.keys(h.calls[0]!.body as object)).not.toContain('file');
    expect(JSON.stringify(h.calls[0]!.body)).not.toMatch(/[A-Za-z]:\\\\/);
  });

  it('accepting and reserving name the artifact’s revision; a new version names its base; fetch and cancel carry the token', async () => {
    for (let n = 0; n < 5; n++) h.answers.push(reply({ ok: true, commandKey: 'k', durability: 'accepted', code: null, current: null, availability: 'fetching', transfer: null, cancelled: true, versionId: rid(33), accepted: true }));
    await workApi.accept(PROJECT, rid(30), rid(32), 6, 'key-1234567a');
    await workApi.reserve(PROJECT, rid(30), 6, 30 * 60_000, 'key-1234567b');
    await workApi.propose(PROJECT, rid(30), { base: rid(31), note: 'x', accept: true, requestKey: 'key-1234567c' });
    await workApi.fetch(PROJECT, rid(30), rid(32));
    await workApi.cancel(PROJECT, rid(30), rid(32));
    expect(h.calls.map((c) => c.body)).toEqual([
      { expectedRevision: 6, requestKey: 'key-1234567a' }, { expectedRevision: 6, ttlMs: 1_800_000, requestKey: 'key-1234567b' }, { base: rid(31), note: 'x', accept: true, requestKey: 'key-1234567c' }, {}, {},
    ]);
    expect(h.calls.every((c) => c.headers?.['x-agentic-os-approval'] === 'tok-1')).toBe(true);
    expect(h.calls[3]!.url).toBe(`/api/collab/projects/${PROJECT}/artifacts/${encodeURIComponent(rid(30))}/versions/${encodeURIComponent(rid(32))}/fetch`);
  });

  it('an issue edit sends only what changed, against the revision read; agent owners are kept', async () => {
    const base = issue();
    const set = changedFields(base, { title: 'Export drops the last column', description: base.description, type: 'bug', priority: 'urgent', criteria: 'The last column is in the export\nNo new warnings', policy: 'check', owners: [ADA, ME], dependsOn: [rid(41)] });
    expect(set).toEqual({ title: 'Export drops the last column', priority: 'urgent', owners: [{ kind: 'person', personId: ADA }, { kind: 'person', personId: ME }, base.owners[1]] });
    h.answers.push(reply({ ok: true, commandKey: 'k', durability: 'accepted', code: null, current: null }));
    await workApi.updateIssue(PROJECT, rid(40), base.revision, set, 'key-12345678');
    expect(h.calls[0]!.body).toEqual({ expectedRevision: 12, set, requestKey: 'key-12345678' });
    expect(changedFields(base, { title: base.title, description: base.description, type: base.type, priority: base.priority, criteria: base.criteria.join('\n'), policy: base.policy, owners: [ADA], dependsOn: base.dependsOn })).toEqual({});
  });

  it('a verification names the attempt and the evidence; a transition names the revision and resolution', async () => {
    h.answers.push(reply({ ok: true, commandKey: 'k', durability: 'accepted', code: null, current: null }), reply({ ok: true, commandKey: 'k', durability: 'accepted', code: null, current: null }));
    await workApi.verify(PROJECT, rid(40), { expectedRevision: 12, attemptId: rid(50), evidenceIds: [rid(60)], result: 'passed', note: '', requestKey: 'key-12345678' });
    await workApi.transition(PROJECT, rid(40), { expectedRevision: 13, to: 'closed', reason: '', resolution: 'resolved', duplicateOf: null, requestKey: 'key-87654321' });
    expect(h.calls[0]!.body).toMatchObject({ attemptId: rid(50), evidenceIds: [rid(60)], expectedRevision: 12 });
    expect(h.calls[1]!.body).toMatchObject({ to: 'closed', resolution: 'resolved', expectedRevision: 13 });
  });
});

describe('closing follows the verification policy and says what is missing', () => {
  it('no reported fix; a fix with no check; a check for another revision; a passing check', () => {
    expect(closeCheck(issue({ attempts: [], currentAttemptId: null }))).toMatch(/only after a fix is reported/);
    expect(closeCheck(issue())).toMatch(/test evidence recorded against the revision it is on now/);
    expect(closeCheck(issue({ verifications: [{ attemptId: rid(50), kind: 'check', result: 'passed', source: { commit: '9999999999', dirty: false }, evidenceIds: [rid(60)], by: ME, note: '', applies: false }] }))).not.toBeNull();
    expect(closeCheck(issue({ verifications: [{ attemptId: rid(50), kind: 'check', result: 'passed', source: { commit: 'abcdef1234', dirty: false }, evidenceIds: [rid(60)], by: ME, note: '', applies: true }] }))).toBeNull();
    // an acceptance never turns a failed check into a pass
    expect(closeCheck(issue({ policy: 'acceptance', verifications: [
      { attemptId: rid(50), kind: 'check', result: 'failed', source: { commit: 'abcdef1234', dirty: false }, evidenceIds: [rid(60)], by: ME, note: '', applies: true },
      { attemptId: rid(50), kind: 'acceptance', result: 'passed', source: { commit: 'abcdef1234', dirty: false }, evidenceIds: [], by: ADA, note: '', applies: true },
    ] }))).not.toBeNull();
    expect(closeCheck(issue({ policy: 'none' }))).toBeNull();
  });

  it('the status card disables Close as resolved and says why; a ready issue says so', () => {
    const blocked = html(createElement(StatusCard, { projectId: PROJECT, issue: issue(), me: me(), all: [] }));
    expect(blocked).toContain('Not ready to close as resolved.');
    expect(blocked).toMatch(/<button[^>]*disabled=""[^>]*>Close as resolved/);
    const ready = html(createElement(StatusCard, { projectId: PROJECT, issue: issue({ policy: 'none' }), me: me(), all: [] }));
    expect(ready).toContain('Ready to close as resolved');
    expect(html(createElement(StatusCard, { projectId: PROJECT, issue: issue(), me: me({ memberRole: 'viewer' }), all: [] }))).toContain('cannot change an issue’s status');
    expect(nextStatuses('closed')).toEqual(['backlog', 'ready']);
    expect(nextStatuses('testing')).not.toContain('testing');
  });

  it('the verify form offers only current tested revisions and installed behaviour of this issue; an acceptance needs an owner or maintainer', () => {
    const list = [evidence(), evidence({ evidenceId: rid(61), current: false, check: { command: 'old run', exitCode: 0, result: 'passed', summary: '' } }), evidence({ evidenceId: rid(62), kind: 'reported-fix', check: null, summary: 'done' })];
    const out = html(createElement(VerifyForm, { projectId: PROJECT, issue: issue(), evidence: list, me: me() }));
    expect(out).toContain('npx vitest run export');
    expect(out).not.toContain('old run');
    expect(out).not.toContain('Reported fix:');
    expect(out).toContain('which your role cannot give');
    expect(html(createElement(VerifyForm, { projectId: PROJECT, issue: issue(), evidence: [], me: me({ memberRole: 'maintainer' }) }))).toContain('Record my acceptance');
  });
});

describe('what the views show', () => {
  it('status, type and priority carry the Issues board’s colour classes and always their words', () => {
    for (const s of ISSUE_STATUSES) expect(html(createElement(StatusChip, { status: s }))).toMatch(new RegExp(`class="ckt-chip ic-s-${s}[^"]*">[A-Z]`));
    for (const t of ISSUE_TYPES) expect(html(createElement(TypeChip, { type: t }))).toMatch(new RegExp(`ic-t-${t}.*</i>[A-Z]`));
    for (const p of ISSUE_PRIORITIES) expect(html(createElement(PriorityChip, { priority: p }))).toMatch(new RegExp(`ic-p-${p}.*</i>[A-Z]`));
    expect(fs.readFileSync(path.resolve(__dirname, '../../knowledge/collab-tabs.css'), 'utf8')).toContain("@import '../../issues/issue-colors.css';");
  });

  it('the issue list and detail: owners, dependency, criteria, links to proposals and decisions, the execution owner, the reported fix as a claim, evidence', () => {
    const people = me().people;
    const list = html(createElement(IssueList, { issues: [issueSummary()], people, selected: rid(40), onSelect: noop, empty: false }));
    expect(list).toContain('Testing');
    expect(list).toContain('Not verified');
    expect(list).toContain('depends on 1');
    expect(html(createElement(IssueList, { issues: [], people, selected: null, onSelect: noop, empty: true }))).toContain('No shared issues yet');
    const out = html(createElement(IssueDetail, { projectId: PROJECT, issue: issue(), evidence: [evidence()], me: me(), all: [issueSummary(), issueSummary({ issueId: rid(41), title: 'Tiles cache', status: 'closed' })], scopeText: 'The whole project', onOpen: noop, artifactNames: new Map([[rid(30), 'cover.png']]) }));
    expect(out).toContain('The last column is in the export');
    expect(out).toContain('Tiles cache');
    expect(out).toContain('Proposal');
    expect(out).toContain('cover.png');
    expect(out).toContain('a proposed version');
    expect(out).toContain('Decision');
    expect(out).toContain('Execution owner');
    expect(out).toContain('Agent <code>builder-1</code>');
    expect(out).toContain('A reported fix is a claim');
    expect(out).toContain('Tested revision');
    expect(out).toContain('For the revision the fix is on now');
    expect(out).toContain('Not ready to close as resolved.');
    expect(out).toContain('Edit…');
  });

  it('evidence names who, which agent, which device, which revision, which check; details on demand; a stale test says it does not verify', () => {
    const out = html(createElement(EvidenceList, { evidence: [evidence({ current: false }), evidence({ evidenceId: rid(63), kind: 'installed-behaviour', check: null, build: { buildId: 'build-0364e1cd', artifactSha256: null, label: 'Build 0364e1cd' }, instance: 'Sam’s desktop app', order: 3, current: null }), evidence({ evidenceId: rid(64), kind: 'packaged-artifact', check: null, outputs: [{ artifactId: rid(30), versionId: rid(31) }], order: 1, current: null })], people: me().people, artifactNames: new Map([[rid(30), 'cover.png']]), empty: 'none' }));
    expect(out).toContain('Agent <code>builder-1</code>');
    expect(out).toContain('commit abcdef1234');
    expect(out).toContain('npx vitest run export');
    expect(out).toContain('<details');
    expect(out).toContain('Windows 11');
    expect(out).toContain('does not verify the fix as it is now');
    expect(out).toContain('Installed: Sam’s desktop app');
    expect(out).toContain('ev-observed');
    expect(out).toContain('ev-build');
    // ordered as the project accepted them, not by the recorder's clock
    expect(out.indexOf('Packaged artifact')).toBeLessThan(out.indexOf('Tested revision'));
    expect(out.indexOf('Tested revision')).toBeLessThan(out.indexOf('Observed installed behaviour'));
    expect(html(createElement(EvidenceList, { evidence: [], people: me().people, empty: 'Nothing yet.' }))).toContain('Nothing yet.');
  });

  it('artifacts: current version with a sibling proposal beside it; size, author, reservation and comments', () => {
    const a = artifact();
    expect(siblingsOf(a.versions, a.headId).map((v) => v.versionId)).toEqual([rid(32)]);
    const list = html(createElement(ArtifactList, { artifacts: [summary({ reservation: { personId: ADA, deviceId: DEV2, until: Date.now() + 20 * 60_000, mine: false } })], me: me(), selected: rid(30), onSelect: noop }));
    expect(list).toContain('cover.png');
    expect(list).toContain('art/cover.png');
    expect(list).toContain('1 proposal waiting');
    expect(list).toContain('Reserved');
    expect(list).toContain('On this PC');
    expect(html(createElement(ArtifactList, { artifacts: [], me: me(), selected: null, onSelect: noop }))).toContain('No artifacts yet');
  });

  it('a version: immutable details with author and device; fetch for on demand, missing and damaged, each said differently; accept offered to an editor', () => {
    const a = artifact();
    const head = html(createElement(VersionRow, { projectId: PROJECT, artifact: a, v: a.versions[1]!, me: me(), pc: true, onConflict: noop }));
    expect(head).toContain('Current version');
    expect(head).toContain('5.00 MB');
    expect(head).toContain('aaaaaaaaaaaa…');
    expect(head).toContain('Ada');
    expect(head).toContain('Put in my folder');
    expect(head).toContain('Preview');
    expect(head).not.toContain('Fetch to this PC');
    const onDemand = html(createElement(VersionRow, { projectId: PROJECT, artifact: a, v: a.versions[2]!, me: me(), pc: true, onConflict: noop }));
    expect(onDemand).toContain('Proposal: not accepted');
    expect(onDemand).toContain('Fetched on demand');
    expect(onDemand).toContain('Fetch to this PC');
    expect(onDemand).toContain('Make this the current version');
    const missing = html(createElement(VersionRow, { projectId: PROJECT, artifact: a, v: version({ availability: 'missing' }), me: me(), pc: true, onConflict: noop }));
    expect(missing).toContain('Not available yet');
    expect(missing).toContain('has not sent it');
    const corrupt = html(createElement(VersionRow, { projectId: PROJECT, artifact: a, v: version({ availability: 'corrupt' }), me: me(), pc: true, onConflict: noop }));
    expect(corrupt).toContain('Damaged copy');
    expect(corrupt).toContain('Fetch again');
    expect(corrupt).not.toContain('Put in my folder');
    const reviewer = html(createElement(VersionRow, { projectId: PROJECT, artifact: a, v: a.versions[2]!, me: me({ memberRole: 'reviewer' }), pc: true, onConflict: noop }));
    expect(reviewer).not.toContain('Make this the current version');
    const door = html(createElement(VersionRow, { projectId: PROJECT, artifact: a, v: a.versions[1]!, me: me(), pc: false, onConflict: noop }));
    expect(door).not.toContain('Put in my folder');
  });

  it('a reservation: whose, when it lapses by the host’s clock, and that lapsed work is kept', () => {
    expect(reservationWords(null)).toBeNull();
    expect(reservationWords({ until: 10_000, mine: false }, 20_000)?.lapsed).toBe(true);
    expect(reservationWords({ until: 10_000, mine: false }, 20_000)?.label).toMatch(/work is kept as a proposal/);
    expect(reservationWords({ until: 20 * 60_000, mine: true }, 0)?.label).toMatch(/^You hold for editing: it lapses in 20 minutes/);
    const held = html(createElement(Reservation, { projectId: PROJECT, artifact: artifact({ reservation: { personId: ADA, deviceId: DEV, until: Date.now() + 3600_000, mine: false } }), me: me() }));
    expect(held).toContain('Reserved for editing');
    expect(held).toContain('Ada');
    expect(held).not.toContain('>Reserve<');
    const free = html(createElement(Reservation, { projectId: PROJECT, artifact: artifact(), me: me() }));
    expect(free).toContain('Not reserved');
    expect(free).toContain('Reserve');
  });
});

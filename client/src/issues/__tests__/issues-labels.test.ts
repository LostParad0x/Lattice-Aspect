import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AttemptsSection, AvailabilitySection, EvidenceList, LabelsRow, VerificationSection } from '../DetailSections';
import { labelTone, nextAction } from '../view';
import { attempt, build, COLLECTOR, detailOf, issue, observation, OWNER, ver } from './issues-fixtures';

/**
 * The detail's labels and sections drawn from fixture records (assignment section 7): each label comes from the shared
 * derivations the service applies, claims no more than the records show, and says provenance in words. Main states:
 * a fix reported and unverified; an agent's claim; the owner's acceptance with no build; an observed check in a confirmed
 * build; a failed check that stays failed beside a later agent pass; a stale record; an instance whose report is old.
 */

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el).replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const text = (h: string) => h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('derived labels', () => {
  it('a fix reported, nothing checked: "Fix reported" and "Verification needed", and the next step is to verify', () => {
    const d = detailOf(issue());
    expect(d.labels).toEqual(['Fix reported', 'Verification needed']);
    const out = html(createElement(LabelsRow, { labels: d.labels }));
    expect(out).toContain('>Fix reported<');
    expect(out).toContain('class="is-label t-warn">Verification needed');
    expect(nextAction(d).kind).toBe('verify');
  });

  it('an agent reports its checks passed: still "verification needed", said as the agent’s report', () => {
    const d = detailOf(issue({ verifications: [ver({})] }));
    expect(d.labels).toContain('Agent says checks passed. Needs verifying');
    expect(labelTone('Agent says checks passed. Needs verifying')).toBe('warn');
    const sec = text(html(createElement(VerificationSection, { v: d.verification })));
    expect(sec).toContain('Agent reported');
    expect(sec).not.toContain('Observed check');
  });

  it('the owner accepted it and no build holds it: "Accepted by the owner" and "Verified, waiting for a build"', () => {
    const d = detailOf(issue({ verifications: [ver({ kind: 'acceptance', method: 'Accepted by the owner', scope: 'Tried it at 3440', provenance: 'owner-accepted', performer: OWNER })] }));
    expect(d.labels).toEqual(['Fix reported', 'Accepted by the owner', 'Verified, waiting for a build']);
    expect(nextAction(d).kind).toBe('build');
    const sec = text(html(createElement(VerificationSection, { v: d.verification })));
    expect(sec).toContain('Owner accepted');
    expect(sec).toContain('scope: Tried it at 3440');
  });

  it('an observed check in a confirmed build: "Verified by an observed check" and "Included in build B105"', () => {
    const i = issue({ verifications: [ver({ provenance: 'observed-check', performer: COLLECTOR, checkId: 'chk_1', exitCode: 0 })] });
    const b105 = build('B105', 'bld_105_abcdef0123456789', [{ issueId: 'iss_142', issueKey: 'AOS-142', attemptId: 'att_1', attemptNumber: 1, basis: 'integration', certainty: 'confirmed', why: 'integrated' }]);
    const d = detailOf(i, [b105]);
    expect(d.labels).toEqual(['Fix reported', 'Verified by an observed check', 'Included in build B105']);
    expect(nextAction(d).kind).toBe('close');
    const av = text(html(createElement(AvailabilitySection, { detail: d })));
    expect(av).toContain('B105');
    expect(av).toContain('Confirmed');
    // the exact identity is there, folded away
    expect(html(createElement(AvailabilitySection, { detail: d }))).toMatch(/<details class="is-more is-exact"><summary>Exact versions and records<\/summary>[\s\S]*bld_105_abcdef0123456789/);
  });

  it('an instance whose last report is older than fifteen minutes: "This instance last reported B104 …; its current state is unknown"', () => {
    const b104 = build('B104', 'bld_104_0123456789abcdef', [], '2026-11-18T09:00:00.000Z');
    const d = detailOf(issue(), [b104], [observation('bld_104_0123456789abcdef', '2026-11-19T12:00:00.000Z')]);
    const line = d.labels.find((l) => l.startsWith('This instance'));
    expect(line).toMatch(/^This instance last reported B104 at 2026-11-19 12:00 UTC; its current state is unknown$/);
    const av = text(html(createElement(AvailabilitySection, { detail: d })));
    expect(av).toContain('last reported B104');
    expect(av).toContain('Unknown whether it runs the fix');
  });

  it('a failed observed check stays failed beside a later agent pass, and both records stay visible', () => {
    const d = detailOf(issue({ verifications: [ver({ provenance: 'observed-check', performer: COLLECTOR, result: 'failed', exitCode: 1, at: '2026-11-19T11:10:00.000Z' }), ver({ at: '2026-11-19T11:40:00.000Z' })] }));
    expect(d.verification.state).toBe('failed');
    expect(d.labels).toContain('Verification failed');
    expect(labelTone('Verification failed')).toBe('bad');
    const sec = html(createElement(VerificationSection, { v: d.verification }));
    expect(sec).toContain('is-ver failed');
    expect(text(sec)).toContain('Observed check');
    expect(text(sec)).toContain('Agent reported');
    expect(text(sec)).toContain('exit 1');
    expect(nextAction(d).kind).toBe('failed');
  });

  it('a record for an earlier source is stale: kept, marked, and the state says so', () => {
    const a = attempt({ source: { commit: 'ffff1234aa', dirty: false }, sourceHistory: [{ source: { commit: 'abc1234def', dirty: false }, at: '2026-11-19T11:50:00.000Z', by: { kind: 'agent', id: 'ag', label: 'Builder', via: 'managed-tool' } }] });
    const d = detailOf(issue({ attempts: [a], verifications: [ver({ provenance: 'observed-check', performer: COLLECTOR })] }));
    expect(d.verification.state).toBe('stale');
    expect(d.labels).toContain('Verification stale: the source changed since it was checked');
    const sec = html(createElement(VerificationSection, { v: d.verification }));
    expect(sec).toContain('1 stale record');
    expect(sec).toContain('Stale: checked an earlier source');
  });
});

describe('attempts and evidence', () => {
  it('a regression attempt is said, and the earlier attempt is kept', () => {
    const i = issue({ attempts: [attempt({ state: 'superseded' }), attempt({ id: 'att_2', number: 2, state: 'open', regression: true, reason: 'Came back in B106', reportedAt: undefined, provenance: undefined })], currentAttemptId: 'att_2' });
    const out = text(html(createElement(AttemptsSection, { issue: i })));
    for (const t of ['Attempt 2', 'Regression', 'Why: Came back in B106', 'Attempt 1', 'Superseded', 'Current']) expect(out, t).toContain(t);
  });

  it('evidence: an image inline, a bounded excerpt, a download, and a removed piece as a tombstone', () => {
    const out = html(createElement(EvidenceList, {
      projectId: 'agentic-os', issueId: 'iss_142', evidence: [
        { id: 'ev_1', kind: 'screenshot', name: 'board.png', blob: { sha256: 'a'.repeat(64), bytes: 20480, type: 'image/png', image: true }, origin: { kind: 'upload' }, addedAt: '2026-11-19T10:05:00.000Z', addedBy: OWNER, provenance: 'manual' },
        { id: 'ev_2', kind: 'test-output', name: 'npm test', text: 'x'.repeat(1500), origin: { kind: 'text' }, addedAt: '2026-11-19T10:06:00.000Z', addedBy: OWNER, provenance: 'manual' },
        { id: 'ev_3', kind: 'file', name: 'secret-log.txt', origin: { kind: 'upload' }, addedAt: '2026-11-19T10:07:00.000Z', addedBy: OWNER, provenance: 'manual', removed: { at: '2026-11-19T10:08:00.000Z', by: OWNER, reason: 'Held a token' } },
      ],
    }));
    expect(out).toContain('<img src="/api/issues/agentic-os/iss_142/evidence/ev_1/file" alt="board.png" loading="lazy"');
    expect(out).toContain('href="/api/issues/agentic-os/iss_142/evidence/ev_1/file?download=1"');
    expect(out).toContain('Show all 1,500 characters');
    expect(text(out)).toContain('removed by Robin');
    expect(text(out)).toContain('Held a token');
    expect(out).not.toContain('evidence/ev_3/file');
  });
});

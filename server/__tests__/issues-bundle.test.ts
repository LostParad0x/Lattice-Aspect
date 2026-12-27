import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { PNG, agent, issuesApp, key, owner, restartService } from './issues-fixture.js';
import { pageCookieOf } from './helpers.js';
import { bundlesFor } from '../issues/bundle.js';
import { readZip, writeZip } from '../issues/zip.js';
import type { IssueService } from '../issues/service.js';
import { BUNDLE_LIMITS, RESULT_FORMAT, parseResultFile, type BundleManifest } from '../../shared/issue-bundle.js';

/**
 * Export and result import (package F, 2026-11-19; docs/issues/notes/F.md). Section 12 row "Export/import round trip": a
 * valid preview and selective application; duplicate, stale and invalid results handled; cross-project mismatches fail;
 * untouched issues stay unchanged. Also "Fix report and verification": an imported "fixed" claim is an imported report,
 * never verified, built or installed. The bundle's own validator is run as a child process with a hard time limit.
 */
type Result = Record<string, unknown>;
const capture = (svc: IssueService, title: string, projectId = 'aos', acceptance: string[] = []) => svc.create({ idempotencyKey: key(), projectId, title, description: `About ${title}.`, type: 'bug', priority: 'medium', labels: [], status: 'ready', acceptance }, owner).issue;

async function setup() {
  const f = issuesApp(), svc = f.h.ctx.issues!;
  const a = capture(svc, 'Drop-down closes at once', 'aos', ['The model drop-down opens and stays open']);
  const b = capture(svc, 'Board scrolls slowly');
  const c = capture(svc, 'Untouched issue');
  const log = svc.addEvidenceText('aos', a.id, { idempotencyKey: key(), kind: 'log-excerpt', name: 'crash.log', text: 'TypeError at dropdown.tsx:42' }, owner).evidence;
  const shot = (await svc.addEvidenceUpload('aos', a.id, { name: 'screen shot.png', body: PNG, idempotencyKey: key() }, owner)).evidence;
  const privateNote = svc.addEvidenceText('aos', a.id, { idempotencyKey: key(), kind: 'message-excerpt', name: 'private chat', text: 'NOT-SELECTED private conversation text' }, owner).evidence;
  return { f, svc, a: svc.get('aos', a.id), b, c, log, shot, privateNote };
}
type Setup = Awaited<ReturnType<typeof setup>>;

async function exportBundle(s: Setup, selection: unknown) {
  const res = await s.f.h.app.request('http://127.0.0.1:4871/api/issues/projects/aos/bundle', { method: 'POST', headers: { ...s.f.page, cookie: pageCookieOf(s.f.h.ctx), 'content-type': 'application/json' }, body: JSON.stringify(selection) });
  const bytes = Buffer.from(await res.arrayBuffer());
  return { res, bytes };
}
async function exported(s: Setup) {
  const { res, bytes } = await exportBundle(s, { issues: [{ issueId: s.a.id, evidenceIds: [s.log.id, s.shot.id] }, { issueId: s.b.id, evidenceIds: [] }, { issueId: s.c.id, evidenceIds: [] }], instructions: 'Fix what you can; leave the rest.' });
  expect(res.status).toBe(200);
  const entries = readZip(bytes);
  const root = entries[0]!.name.split('/')[0]!;
  const file = (name: string) => entries.find((e) => e.name === `${root}/${name}`)?.data;
  const manifest = JSON.parse(file('bundle.json')!.toString('utf8')) as BundleManifest;
  return { res, bytes, entries, root, file, manifest };
}
const resultFile = (m: BundleManifest, results: Result[], over: Result = {}) => JSON.stringify({ format: RESULT_FORMAT, version: 1, bundleId: m.bundleId, projectId: m.project.id, author: { label: 'Codex on the laptop' }, results, ...over });
const fixed = (m: BundleManifest, issueKey: string, extra: Result = {}): Result => {
  const i = m.issues.find((x) => x.key === issueKey)!;
  return { resultId: `r-${issueKey}-${Math.random().toString(36).slice(2, 8)}`, issueId: i.issueId, key: i.key, baseRevision: i.revision, outcome: 'fixed', summary: 'The drop-down lost focus on open; it keeps it now.', cause: 'A blur handler closed it.', changes: [{ kind: 'file', path: 'client/src/dropdown.tsx', summary: 'keep focus' }, { kind: 'commit', sha: 'abcdef1234567' }], source: { commit: 'abcdef1234567', dirty: false }, checks: [{ command: 'npm test', result: '42 passed', passed: true }], releaseNote: 'The model drop-down opens again.', ...extra };
};
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aos-bundle-'));
/** Runs the bundle's validator as a child process: hard 20 s limit, one process at a time. */
function runValidator(dir: string, resultName: string) {
  const r = spawnSync(process.execPath, [path.join(dir, 'validate-result.mjs'), path.join(dir, resultName)], { encoding: 'utf8', timeout: 20_000, windowsHide: true });
  return { code: r.status, out: `${r.stdout}${r.stderr}`, timedOut: r.signal !== null };
}

describe('the bundle', () => {
  it('round trip: export only what was selected, an agent writes a result with only the bundle, the validator passes it, preview, selective apply, a repeat changes nothing', async () => {
    const s = await setup();
    const { svc, a, b, c, log, shot } = s;
    // the size summary writes nothing and says what would go in
    const sum = await s.f.req('POST', '/api/issues/projects/aos/bundle/preview', { issues: [{ issueId: a.id, evidenceIds: [log.id, shot.id] }, { issueId: b.id, evidenceIds: [] }] });
    expect(sum.status).toBe(200);
    expect(sum.json).toMatchObject({ issues: 2, evidence: 2, problems: [] });
    expect(sum.json.rows[0].evidence.map((e: { name: string; selected: boolean }) => [e.name, e.selected])).toEqual([['crash.log', true], ['screen shot.png', true], ['private chat', false]]);
    expect(bundlesFor(svc).exports()).toEqual([]);

    const x = await exported(s);
    expect(x.res.headers.get('content-type')).toBe('application/zip');
    expect(x.res.headers.get('content-disposition')).toMatch(/^attachment; filename="agentic-os-aos-issues-\d{8}-\d{4}\.zip"/);
    const names = x.entries.map((e) => e.name.slice(x.root.length + 1));
    expect(names).toEqual(['README.md', 'BRIEF.md', 'bundle.json', 'result.schema.json', 'result.example.json', 'validate-result.mjs', `evidence/AOS-1/${log.id}.txt`, `evidence/AOS-1/${shot.id}.png`]);
    expect(x.root).toBe(x.manifest.bundleId);
    expect(x.manifest).toMatchObject({ format: 'agentic-os.issue-bundle', version: 1, project: { id: 'aos', name: 'Agentic OS', prefix: 'AOS' }, result: { format: RESULT_FORMAT, version: 1 }, instructions: 'Fix what you can; leave the rest.' });
    expect(x.manifest.issues.map((i) => [i.key, i.issueId, i.revision])).toEqual([['AOS-1', a.id, a.revision], ['AOS-2', b.id, 1], ['AOS-3', c.id, 1]]);
    expect(x.manifest.issues[0]!.acceptance).toEqual(['The model drop-down opens and stays open']);
    expect(x.file(`evidence/AOS-1/${shot.id}.png`)!.equals(PNG)).toBe(true);
    // only the selected evidence: the private excerpt on the same issue is nowhere in the bundle
    for (const e of x.entries) expect(e.data.toString('latin1')).not.toContain('NOT-SELECTED');
    expect(x.file('BRIEF.md')!.toString('utf8')).toContain(`## AOS-1: Drop-down closes at once\n\n- issueId: \`${a.id}\` · baseRevision: ${a.revision}`);
    expect(x.file('README.md')!.toString('utf8')).toContain('it is not the file format of any other tool');
    expect(JSON.parse(x.file('result.schema.json')!.toString('utf8'))).toMatchObject({ $schema: 'https://json-schema.org/draft/2020-12/schema', properties: { version: { const: 1 } } });
    // exporting changed no issue
    for (const i of [a, b, c]) expect(svc.get('aos', i.id).revision).toBe(i.revision);

    // the agent has only the bundle: unpack it, write a result, run the validator (no MCP, no Agentic OS)
    const dir = tmp();
    for (const e of x.entries) { const to = path.join(dir, ...e.name.slice(x.root.length + 1).split('/')); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, e.data); }
    const ra = fixed(x.manifest, 'AOS-1', { evidenceRefs: [log.id], attachments: [{ name: 'test-output.txt', kind: 'test-output', text: '42 passed, 0 failed' }] });
    const rb = { resultId: 'r-b-1', issueId: b.id, baseRevision: 1, outcome: 'needs-info', summary: 'Cannot tell which board is slow; which project and how many cards?' };
    const text = resultFile(x.manifest, [ra, rb]);
    fs.writeFileSync(path.join(dir, 'result.json'), text);
    const ok = runValidator(dir, 'result.json');
    expect([ok.code, ok.timedOut]).toEqual([0, false]);
    expect(ok.out).toContain('VALID: 2 result(s), checked against bundle.json.');
    const example = runValidator(dir, 'result.example.json');
    expect(example.code).toBe(1);
    expect(example.out).toContain('this is the example result');

    // preview: every change in plain words, with the submitting principal and the claimed author apart; nothing applied
    const pre = await s.f.req('POST', '/api/issues/projects/aos/import/preview', { text });
    expect(pre.status).toBe(200);
    expect(pre.json).toMatchObject({ bundleId: x.manifest.bundleId, principal: { id: 'owner' }, author: { label: 'Codex on the laptop' }, counts: { ready: 2, stale: 0, applied: 0, blocked: 0, invalid: 0 }, untouched: [{ issueId: c.id, key: 'AOS-3' }] });
    expect(pre.json.provenance).toMatch(/^Submitted by .+; written \(as the file says\) by Codex on the laptop\. Every change is stored as imported/);
    const rowA = pre.json.rows.find((r: { resultId: string }) => r.resultId === ra.resultId);
    expect(rowA).toMatchObject({ status: 'ready', key: 'AOS-1', against: a.revision, outcome: 'fixed' });
    expect(rowA.changes).toEqual(expect.arrayContaining([expect.stringMatching(/^Record an imported fix report on AOS-1 .*2 changes named, 1 check kept as imported claims, not verification\.$/), 'AOS-1 moves from Ready to Testing (the only status change a fix report makes).', 'AOS-1\'s empty release-note text is filled from the result.', 'Verifies, builds, installs and closes nothing.']));
    expect(svc.get('aos', a.id).revision).toBe(a.revision);

    // apply only the accepted one
    const applied = await s.f.req('POST', '/api/issues/projects/aos/import/apply', { text, decisions: [{ resultId: ra.resultId, accept: true }, { resultId: 'r-b-1', accept: false }] });
    expect(applied.status).toBe(200);
    expect(applied.json.applied.map((r: { key: string }) => r.key)).toEqual(['AOS-1']);
    expect(applied.json.skipped).toEqual([{ resultId: 'r-b-1', key: 'AOS-2', reason: 'Rejected: left as it was.' }]);
    const d = svc.detail('aos', a.id);
    expect(d.issue.status).toBe('testing');
    expect(d.issue.attempts[0]).toMatchObject({ state: 'reported', provenance: 'imported', reportedBy: { kind: 'import', id: 'owner', via: 'import', claimedAuthor: { label: 'Codex on the laptop' } }, source: { commit: 'abcdef1234567', dirty: false } });
    expect(d.verification).toMatchObject({ state: 'passed', provenance: 'imported' });
    expect(d.labels).toEqual(['Fix reported (imported)', 'Imported report says checks passed. Needs verifying']);
    expect(d.labels.some((l) => /Verified|Included|Running|build/i.test(l))).toBe(false);
    expect(d.availability.builds).toEqual([]);
    expect(d.issue.releaseNote).toBe('The model drop-down opens again.');
    const imported = d.issue.evidence.filter((e) => e.provenance === 'imported');
    expect(imported.map((e) => [e.name, e.kind])).toEqual([[`Imported result ${ra.resultId}`, 'message-excerpt'], ['test-output.txt', 'test-output']]);
    expect(imported[0]!.text).toContain(`Relies on evidence: ${log.id} (crash.log)`);
    expect(imported[0]!.text).toContain('Written by (as the file says): Codex on the laptop. Submitted by: ');
    expect(svc.get('aos', b.id).revision).toBe(1);
    expect(svc.get('aos', c.id).revision).toBe(1);

    // a repeat of the same result has no further effect
    const revAfter = svc.get('aos', a.id).revision;
    const again = bundlesFor(svc).applyImport('aos', text, [{ resultId: ra.resultId as string, accept: true }], owner);
    expect(again.applied).toEqual([]);
    expect(again.skipped[0]).toMatchObject({ resultId: ra.resultId, reason: 'Already imported: nothing changed.' });
    expect(again.preview.rows.find((r) => r.resultId === ra.resultId)!.status).toBe('applied');
    expect(svc.get('aos', a.id).revision).toBe(revAfter);
    // and the same result id with other content is refused, not applied over the first
    const altered = resultFile(x.manifest, [{ ...ra, summary: 'Something else entirely.' }]);
    expect(bundlesFor(svc).previewImport('aos', altered, [], owner).rows[0]).toMatchObject({ status: 'invalid', problems: [expect.stringMatching(/already imported with different content/)] });
  });

  it('several results for one issue: one apply applies one; the other is stale afterwards and is reconciled against the latest record', async () => {
    const s = await setup();
    const x = await exported(s);
    const one = fixed(x.manifest, 'AOS-2', { resultId: 'first' }), two = fixed(x.manifest, 'AOS-2', { resultId: 'second', summary: 'Another take.' });
    const text = resultFile(x.manifest, [one, two]);
    const pre = bundlesFor(s.svc).previewImport('aos', text, [], owner);
    expect(pre.rows.map((r) => [r.resultId, r.status, r.sameIssue])).toEqual([['first', 'ready', ['second']], ['second', 'ready', ['first']]]);
    expect(pre.rows[0]!.warnings[0]).toMatch(/AOS-2 has 2 results in this file; one apply applies at most one/);
    const out = bundlesFor(s.svc).applyImport('aos', text, [{ resultId: 'first', accept: true }, { resultId: 'second', accept: true }], owner);
    expect(out.applied.map((r) => r.resultId)).toEqual(['first']);
    expect(out.skipped[0]).toMatchObject({ resultId: 'second', reason: expect.stringMatching(/Another result for AOS-2 was applied in this import/) });
    const now = bundlesFor(s.svc).previewImport('aos', text, [], owner).rows.find((r) => r.resultId === 'second')!;
    expect(now.status).toBe('stale');
    const fresh = bundlesFor(s.svc).previewImport('aos', text, ['second'], owner).rows.find((r) => r.resultId === 'second')!;
    expect(fresh).toMatchObject({ status: 'ready', reconciled: true, against: s.svc.get('aos', s.b.id).revision });
    expect(bundlesFor(s.svc).applyImport('aos', text, [{ resultId: 'second', accept: true, against: fresh.against }], owner).applied.map((r) => r.resultId)).toEqual(['second']);
    expect(s.svc.get('aos', s.b.id).attempts[0]!.reportedBy?.claimedAuthor?.label).toBe('Codex on the laptop');
  });

  it('a stale issue revision is never forced: listed with what changed, reconciled with a fresh preview, refused if it changes again', async () => {
    const s = await setup();
    const x = await exported(s);
    const r = fixed(x.manifest, 'AOS-1', { resultId: 'stale-1' });
    const text = resultFile(x.manifest, [r]);
    s.svc.update('aos', s.a.id, { expectedRevision: s.svc.get('aos', s.a.id).revision, title: 'Drop-down closes at once on Windows' }, owner);
    const pre = bundlesFor(s.svc).previewImport('aos', text, [], owner).rows[0]!;
    expect(pre).toMatchObject({ status: 'stale', baseRevision: s.a.revision, currentRevision: s.a.revision + 1 });
    expect(pre.changedSince).toEqual(expect.arrayContaining(['Title is now "Drop-down closes at once on Windows"', expect.stringMatching(/UTC: .*changed the title of AOS-1/)]));
    const skipped = bundlesFor(s.svc).applyImport('aos', text, [{ resultId: 'stale-1', accept: true }], owner);
    expect(skipped.applied).toEqual([]);
    expect(skipped.skipped[0]!.reason).toMatch(/^Not applied \(stale\): AOS-1 changed since the export/);
    expect(s.svc.get('aos', s.a.id).status).toBe('ready');
    // reconciled: a fresh preview against the latest record, then the issue changes again before apply: refused
    const fresh = bundlesFor(s.svc).previewImport('aos', text, ['stale-1'], owner).rows[0]!;
    expect(fresh).toMatchObject({ status: 'ready', reconciled: true, against: s.a.revision + 1 });
    s.svc.update('aos', s.a.id, { expectedRevision: s.a.revision + 1, priority: 'high' }, owner);
    const refused = bundlesFor(s.svc).applyImport('aos', text, [{ resultId: 'stale-1', accept: true, against: fresh.against }], owner);
    expect(refused.applied).toEqual([]);
    expect(refused.failed[0]!.reason).toMatch(/changed again since your preview \(now revision \d+\)\. Nothing was applied/);
    expect(s.svc.get('aos', s.a.id).attempts).toEqual([]);
    const latest = bundlesFor(s.svc).previewImport('aos', text, ['stale-1'], owner).rows[0]!;
    expect(bundlesFor(s.svc).applyImport('aos', text, [{ resultId: 'stale-1', accept: true, against: latest.against }], owner).applied).toHaveLength(1);
  });

  it('a partly invalid batch: valid results still preview and apply; each invalid one is listed with its reasons (claims, unsafe paths and names, references, oversize)', async () => {
    const s = await setup();
    const x = await exported(s);
    const m = x.manifest, base = (k: string, id: string, extra: Result) => ({ ...fixed(m, k), resultId: id, ...extra });
    const results: Result[] = [
      base('AOS-2', 'good', {}),
      base('AOS-1', 'claims', { verified: true, buildId: 'B105', installed: true }),
      base('AOS-1', 'escape', { changes: [{ kind: 'file', path: '../../outside/secret.txt' }] }),
      base('AOS-1', 'abs', { changes: [{ kind: 'file', path: 'C:/Windows/system.ini' }] }),
      base('AOS-1', 'name', { attachments: [{ name: '..\\evil.txt', kind: 'log-excerpt', text: 'x' }] }),
      base('AOS-1', 'ref', { evidenceRefs: [s.privateNote.id] }),
      base('AOS-1', 'huge', { attachments: [{ name: 'big.txt', kind: 'log-excerpt', text: 'y'.repeat(BUNDLE_LIMITS.attachmentChars + 1) }] }),
      { resultId: 'typed', issueId: s.a.id, baseRevision: 'one', outcome: 'done', summary: '' },
      base('AOS-1', 'example-copy', {}),
    ];
    const text = resultFile(m, results);
    const pre = bundlesFor(s.svc).previewImport('aos', text, [], owner);
    const by = (id: string) => pre.rows.find((r) => r.resultId === id)!;
    expect(by('good').status).toBe('ready');
    expect(pre.counts).toMatchObject({ ready: 1, invalid: 8 });
    expect(by('claims').problems[0]).toMatch(/cannot claim "verified", "buildId", "installed"/);
    expect(by('escape').problems.join(' ')).toMatch(/unsafe path: .*climbs out of its folder/);
    expect(by('abs').problems.join(' ')).toMatch(/unsafe path: .*not relative to the project/);
    expect(by('name').problems.join(' ')).toMatch(/unsafe name: .*not a plain file name/);
    expect(by('ref').problems.join(' ')).toMatch(new RegExp(`Evidence reference ${s.privateNote.id} is not evidence the bundle carried for AOS-1`));
    expect(by('huge').problems.join(' ')).toMatch(/longer than 20000 characters/);
    expect(by('typed').problems.join(' ')).toMatch(/baseRevision: Expected number.*outcome: Invalid enum value.*summary: empty/);
    expect(by('example-copy').problems.join(' ')).toMatch(/example result/);
    const out = bundlesFor(s.svc).applyImport('aos', text, results.map((r) => ({ resultId: r.resultId as string, accept: true })), owner);
    expect(out.applied.map((r) => r.resultId)).toEqual(['good']);
    expect(out.skipped.map((r) => r.resultId)).toEqual(['claims', 'escape', 'abs', 'name', 'ref', 'huge', 'typed', 'example-copy']);
    expect(out.skipped.every((r) => r.reason.startsWith('Not applied (invalid)'))).toBe(true);
    expect(s.svc.get('aos', s.a.id).attempts).toEqual([]);
    expect(s.svc.get('aos', s.c.id).revision).toBe(1);
    // whole-file problems stop the file: an unsupported version, another format, too many results, too many bytes, not JSON
    expect(() => bundlesFor(s.svc).previewImport('aos', resultFile(m, [fixed(m, 'AOS-1')], { version: 2 }), [], owner)).toThrow(/Unsupported result schema version 2; this Lattice Aspect reads version 1/);
    expect(() => bundlesFor(s.svc).previewImport('aos', resultFile(m, [fixed(m, 'AOS-1')], { format: 'other.tool' }), [], owner)).toThrow(/not a Lattice Aspect result file/);
    expect(() => bundlesFor(s.svc).previewImport('aos', resultFile(m, Array.from({ length: 101 }, (_, n) => fixed(m, 'AOS-1', { resultId: `r${n}` }))), [], owner)).toThrow(/101 results; at most 100/);
    expect(parseResultFile(' '.repeat(BUNDLE_LIMITS.resultBytes + 1)).problems[0]).toMatch(/at most 2097152 are read/);
    expect(() => bundlesFor(s.svc).previewImport('aos', '{not json', [], owner)).toThrow(/not JSON/);
    const big = await s.f.req('POST', '/api/issues/projects/aos/import/preview', { text: 'z'.repeat(BUNDLE_LIMITS.resultBytes + 70 * 1024) });
    expect(big.status).toBe(413);
  });

  it('missing, archived and foreign targets, removed evidence and cross-project mismatches', async () => {
    const s = await setup();
    const lodIssue = capture(s.svc, 'Lodestone thing', 'lod');
    const x = await exported(s);
    const m = x.manifest;
    // evidence removed since the export: a warning, the result still applies, the note says so
    s.svc.removeEvidence('aos', s.a.id, s.log.id, 'Contained a token', owner);
    const withRef = fixed(m, 'AOS-1', { resultId: 'refs', evidenceRefs: [s.log.id] });
    const row = bundlesFor(s.svc).previewImport('aos', resultFile(m, [withRef]), [], owner).rows[0]!;
    expect(row.status).toBe('stale');
    const rec = bundlesFor(s.svc).previewImport('aos', resultFile(m, [withRef]), ['refs'], owner).rows[0]!;
    expect(rec.warnings).toEqual(expect.arrayContaining([expect.stringMatching(new RegExp(`Evidence ${s.log.id} was removed from AOS-1 since the export`))]));
    bundlesFor(s.svc).applyImport('aos', resultFile(m, [withRef]), [{ resultId: 'refs', accept: true, against: rec.against }], owner);
    expect(s.svc.get('aos', s.a.id).evidence.find((e) => e.name === 'Imported result refs')!.text).toContain(`${s.log.id} (crash.log) (removed since the export)`);
    // an archived issue, a foreign issue (another project), an id that is nowhere
    const issueB = s.svc.get('aos', s.b.id);
    s.svc.store.writeIssue({ ...issueB, archived: { at: new Date().toISOString(), by: owner, reason: 'Old' } }, 'AOS-2');
    const foreign = { ...fixed(m, 'AOS-3', { resultId: 'foreign' }), issueId: lodIssue.id, key: undefined };
    const nowhere = { ...fixed(m, 'AOS-3', { resultId: 'nowhere' }), issueId: 'iss_nowhere', key: undefined };
    const rows = bundlesFor(s.svc).previewImport('aos', resultFile(m, [fixed(m, 'AOS-2', { resultId: 'archived' }), foreign, nowhere]), [], owner).rows;
    expect(rows.map((r) => [r.resultId, r.status])).toEqual([['archived', 'invalid'], ['foreign', 'invalid'], ['nowhere', 'invalid']]);
    expect(rows[0]!.problems).toEqual(['AOS-2 is archived; nothing is imported into it.']);
    expect(rows[1]!.problems).toEqual([`Issue ${lodIssue.id} belongs to another project (Lodestone); a result applies only to its own project.`]);
    expect(rows[2]!.problems).toEqual([`Issue iss_nowhere was not in bundle ${m.bundleId}.`]);
    // the file names another project, or comes through another project's route, or answers an unknown bundle: refused whole
    expect(() => bundlesFor(s.svc).previewImport('aos', resultFile(m, [fixed(m, 'AOS-1')], { projectId: 'lod' }), [], owner)).toThrow(/is for project "lod", not Agentic OS/);
    const viaLod = await s.f.req('POST', '/api/issues/projects/lod/import/preview', { text: resultFile(m, [fixed(m, 'AOS-1')]) });
    expect([viaLod.status, viaLod.json.error]).toEqual([400, expect.stringMatching(/is for project "aos", not Lodestone/)]);
    expect(() => bundlesFor(s.svc).previewImport('aos', resultFile(m, [fixed(m, 'AOS-1')], { bundleId: 'bnd_unknown12345' }), [], owner)).toThrow(/which this Lattice Aspect did not export/);
    // a target that no longer exists (gone from disk, read by a fresh service)
    fs.rmSync(path.join(s.f.h.config.dataDir, 'issues', 'projects', 'aos', 'issues', `${s.c.id}.json`));
    const fresh = restartService(s.f.h);
    expect(bundlesFor(fresh).previewImport('aos', resultFile(m, [fixed(m, 'AOS-3', { resultId: 'gone' })]), [], owner).rows[0]!.problems).toEqual(['AOS-3 no longer exists in Agentic OS.']);
  });

  it('access is checked before the preview and again at apply; only the owner, through the page\'s guards', async () => {
    const s = await setup();
    const x = await exported(s);
    const text = resultFile(x.manifest, [fixed(x.manifest, 'AOS-1', { resultId: 'acc' })]);
    expect(() => bundlesFor(s.svc).previewImport('aos', text, [], agent())).toThrow(/Only the owner imports results/);
    expect(() => bundlesFor(s.svc).sizeSummary('aos', { issues: [{ issueId: s.a.id, evidenceIds: [] }] }, agent())).toThrow(/Only the owner exports/);
    expect((await s.f.req('POST', '/api/issues/projects/aos/import/preview', { text }, { 'x-agentic-os-approval': 'stale' })).status).toBe(403);
    expect((await s.f.req('POST', '/api/issues/projects/aos/import/apply', { text, decisions: [] }, { origin: 'http://evil.test' })).status).toBe(403);
    expect((await exportBundle(s, { issues: [{ issueId: s.a.id, evidenceIds: [] }], actor: 'agent' })).res.status).toBe(400);
    expect(bundlesFor(s.svc).previewImport('aos', text, [], owner).rows[0]!.status).toBe('ready');
    // the project's issues are archived between preview and apply: refused, nothing changed
    s.svc.archiveProject('aos', 'Paused', owner);
    const before = s.svc.get('aos', s.a.id).revision;
    const res = await s.f.req('POST', '/api/issues/projects/aos/import/apply', { text, decisions: [{ resultId: 'acc', accept: true }] });
    expect([res.status, res.json.error]).toEqual([409, 'Agentic OS is archived. Nothing was imported.']);
    expect(s.svc.get('aos', s.a.id).revision).toBe(before);
    // an export of evidence that is not on the issue, or of a removed one, is refused
    expect((await exportBundle(s, { issues: [{ issueId: s.b.id, evidenceIds: [s.log.id] }] })).res.status).toBe(400);
  });

  it('an apply interrupted after the fix report finishes on the next import, without a second report or note', async () => {
    const s = await setup();
    const x = await exported(s);
    const r = fixed(x.manifest, 'AOS-1', { resultId: 'crashy', attachments: [{ name: 'out.txt', kind: 'test-output', text: 'ok' }] });
    const text = resultFile(x.manifest, [r]);
    const spy = vi.spyOn(s.svc, 'addEvidenceText').mockImplementationOnce(() => { throw new Error('Stopped mid-way.'); });
    const first = bundlesFor(s.svc).applyImport('aos', text, [{ resultId: 'crashy', accept: true }], owner);
    spy.mockRestore();
    expect(first.failed[0]!.reason).toMatch(/^Partly applied \(the fix report is recorded\); importing this file again finishes it\. Stopped mid-way\./);
    expect(s.svc.get('aos', s.a.id).status).toBe('testing');
    const pre = bundlesFor(s.svc).previewImport('aos', text, [], owner).rows[0]!;
    expect(pre).toMatchObject({ status: 'ready', resume: true, against: s.a.revision });
    const second = bundlesFor(s.svc).applyImport('aos', text, [{ resultId: 'crashy', accept: true, against: pre.against }], owner);
    expect(second.applied).toEqual([expect.objectContaining({ resultId: 'crashy', resumed: true })]);
    const issue = s.svc.get('aos', s.a.id);
    expect(issue.attempts).toHaveLength(1);
    expect((issue.attempts[0] as { reportIds?: string[] }).reportIds).toHaveLength(1);
    expect(issue.verifications.filter((v) => v.provenance === 'imported')).toHaveLength(1);
    expect(issue.evidence.filter((e) => e.provenance === 'imported').map((e) => e.name)).toEqual(['Imported result crashy', 'out.txt']);
    expect(bundlesFor(s.svc).previewImport('aos', text, [], owner).rows[0]!.status).toBe('applied');
  });
});

describe('the validator and the zip', () => {
  it('the bundle\'s validator and the import agree on every case (run in-process; the CLI is run as a child process above)', async () => {
    const s = await setup();
    const x = await exported(s);
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'validate-result.mjs'), x.file('validate-result.mjs')!);
    // the script's own validate(), in one child process (hard 20 s limit) that imports it: Node runs it exactly as an agent would
    fs.writeFileSync(path.join(dir, 'runner.mjs'), "import fs from 'node:fs';\nimport { validate } from './validate-result.mjs';\nconst cases = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));\nprocess.stdout.write(JSON.stringify(cases.map((c) => validate(c.text, c.bundle))));\n");
    type Out = { problems: string[]; results: Array<{ problems: string[] }> };
    const runAll = (list: Array<{ text: string; bundle?: unknown }>): Out[] => {
      fs.writeFileSync(path.join(dir, 'cases.json'), JSON.stringify(list));
      const r = spawnSync(process.execPath, [path.join(dir, 'runner.mjs'), path.join(dir, 'cases.json')], { encoding: 'utf8', timeout: 20_000, windowsHide: true });
      expect([r.status, r.signal, r.stderr]).toEqual([0, null, '']);
      return JSON.parse(r.stdout) as Out[];
    };
    const m = x.manifest;
    const cases: Array<[string, string]> = [
      ['valid', resultFile(m, [fixed(m, 'AOS-1', { resultId: 'v1' }), { resultId: 'v2', issueId: s.b.id, baseRevision: 1, outcome: 'cannot-reproduce', summary: 'Smooth here.' }])],
      ['claim', resultFile(m, [fixed(m, 'AOS-1', { resultId: 'c1', status: 'closed' })])],
      ['path', resultFile(m, [fixed(m, 'AOS-1', { resultId: 'p1', changes: [{ kind: 'file', path: 'a\\b.ts' }] })])],
      ['name', resultFile(m, [fixed(m, 'AOS-1', { resultId: 'n1', attachments: [{ name: 'con.txt', kind: 'log-excerpt', text: 'x' }] })])],
      ['unknown field', resultFile(m, [fixed(m, 'AOS-1', { resultId: 'u1', mood: 'great' })])],
      ['source claim', resultFile(m, [fixed(m, 'AOS-1', { resultId: 's1', source: { commit: 'abcdef1', buildId: 'b1' } })])],
      ['duplicate', resultFile(m, [fixed(m, 'AOS-1', { resultId: 'd' }), fixed(m, 'AOS-2', { resultId: 'd' })])],
      ['version', resultFile(m, [fixed(m, 'AOS-1')], { version: 3 })],
      ['author', resultFile(m, [fixed(m, 'AOS-1')], { author: { label: '' } })],
      ['example', resultFile(m, [fixed(m, 'AOS-1', { resultId: 'example-9' })])],
    ];
    // against bundle.json it also checks ids, revisions and evidence references
    const wrongRev = resultFile(m, [{ ...fixed(m, 'AOS-1', { resultId: 'w1' }), baseRevision: 99, evidenceRefs: [s.privateNote.id] }]);
    const outs = runAll([...cases.map(([, text]) => ({ text })), { text: wrongRev, bundle: m }]);
    cases.forEach(([name, text], n) => {
      const server = parseResultFile(text), script = outs[n]!;
      const serverOk = !server.problems.length && server.results.every((r) => !r.problems.length);
      const scriptOk = !script.problems.length && script.results.every((r) => !r.problems.length);
      expect([name, scriptOk]).toEqual([name, serverOk]);
      expect([name, serverOk]).toEqual([name, name === 'valid']);
    });
    expect(outs.at(-1)!.results[0]!.problems).toEqual([`baseRevision 99 is not the revision the bundle carried (${m.issues[0]!.revision})`, `evidenceRefs: ${s.privateNote.id} is not evidence this bundle carried for AOS-1`]);
  });

  it('the zip writer refuses unsafe names before writing; the reader refuses a crafted archive', () => {
    for (const bad of ['../x.txt', '/abs.txt', 'C:/x.txt', 'a\\b.txt', 'a/../b.txt', '.hidden', 'a//b', '']) expect(() => writeZip([{ name: bad, data: Buffer.from('x') }]), bad).toThrow(/not a plain relative name/);
    expect(() => writeZip([{ name: 'a.txt', data: Buffer.from('1') }, { name: 'A.txt', data: Buffer.from('2') }])).toThrow(/twice/);
    const good = writeZip([{ name: 'root/a.txt', data: Buffer.from('hello') }, { name: 'root/sub/b.bin', data: Buffer.from([0, 1, 2]) }], new Date(Date.UTC(2026, 10, 19, 12, 30)));
    expect(readZip(good).map((e) => [e.name, e.data.toString('hex')])).toEqual([['root/a.txt', Buffer.from('hello').toString('hex')], ['root/sub/b.bin', '000102']]);
    // the same bytes with a name changed to climb out (same length): refused by the reader
    const crafted = Buffer.from(good.toString('latin1').split('root/a.txt').join('../../a.tx'), 'latin1');
    expect(() => readZip(crafted)).toThrow(/not a plain relative name/);
    const damaged = Buffer.from(good); damaged[30 + 'root/a.txt'.length] = 'H'.charCodeAt(0);
    expect(() => readZip(damaged)).toThrow(/damaged/);
    expect(() => readZip(Buffer.from('PK not a zip'))).toThrow(/no end record/);
  });
});

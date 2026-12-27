import { BUNDLE_LIMITS, FORBIDDEN_RESULT_CLAIMS, RESULT_FORMAT, RESULT_OUTCOMES, RESULT_VERSION } from '../../shared/issue-bundle.js';
import { ISSUE_LIMITS } from '../../shared/issues.js';

/**
 * What every issue bundle carries for the agent that works on it (2026-11-19; docs/issues/notes/F.md): the result file's
 * JSON Schema (documentation) and validate-result.mjs, a validator with no dependency but Node, which enforces the same
 * rules the import does (shared/issue-bundle.ts parseResultFile; server/__tests__/issues-bundle.test.ts runs both on the
 * same files) and, when bundle.json sits beside it, checks the result against the bundle: its bundle and project, each
 * issue's id, key and revision, and that each evidence reference is evidence the bundle carried.
 *
 * The script is plain text written into the bundle; nothing in Agentic OS runs it. Exit codes: 0 valid, 1 invalid, 2 the
 * file could not be read.
 */
const L = {
  bytes: BUNDLE_LIMITS.resultBytes, results: BUNDLE_LIMITS.results, attachments: BUNDLE_LIMITS.attachments, attachmentChars: BUNDLE_LIMITS.attachmentChars,
  evidenceRefs: BUNDLE_LIMITS.evidenceRefs, summary: ISSUE_LIMITS.summary, technical: ISSUE_LIMITS.technical, text: ISSUE_LIMITS.text, releaseNote: ISSUE_LIMITS.releaseNote,
  changes: ISSUE_LIMITS.changes, checks: ISSUE_LIMITS.checks, command: ISSUE_LIMITS.command, result: ISSUE_LIMITS.result,
};

export const VALIDATOR_SOURCE = `#!/usr/bin/env node
// validate-result.mjs: checks a Lattice Aspect issue result file (format "${RESULT_FORMAT}", version ${RESULT_VERSION}).
// Usage: node validate-result.mjs <result.json> [--bundle <bundle.json>]
// With no --bundle, a bundle.json beside this script is used when there is one. Needs only Node (18 or later).
// Exit codes: 0 valid, 1 invalid (each problem is printed), 2 the file could not be read.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const L = ${JSON.stringify(L)};
const OUTCOMES = ${JSON.stringify(RESULT_OUTCOMES)};
const CLAIMS = ${JSON.stringify(FORBIDDEN_RESULT_CLAIMS)};
const RESULT_KEYS = ['resultId', 'issueId', 'key', 'baseRevision', 'outcome', 'summary', 'cause', 'changes', 'source', 'checks', 'limitations', 'proposedVerification', 'releaseNote', 'technical', 'evidenceRefs', 'attachments'];
const HEAD_KEYS = ['format', 'version', 'bundleId', 'projectId', 'author', 'results'];
const DEVICE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\\..*)?$/i;
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v) => typeof v === 'string';
const filled = (v, max) => str(v) && v.trim().length > 0 && v.length <= max;
const optText = (v, max) => v === undefined || (str(v) && v.length <= max);
const ID = /^[A-Za-z0-9_.:-]{1,160}$/;
const HEX = /^[a-f0-9]{7,64}$/;

function pathProblem(p) {
  if (!str(p) || !p || p.length > 400) return 'a file path is empty or longer than 400 characters';
  if (/\\p{Cc}/u.test(p)) return 'a file path has a control character';
  if (p.includes('\\\\')) return '"' + p.slice(0, 60) + '" uses a backslash; use / between folders';
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.startsWith('~')) return '"' + p.slice(0, 60) + '" is not relative to the project';
  if (p.split('/').some((s) => s === '..' || s === '.')) return '"' + p.slice(0, 60) + '" climbs out of its folder';
  if (p.split('/').some((s) => DEVICE.test(s))) return '"' + p.slice(0, 60) + '" names a device';
  return '';
}
function nameProblem(n) {
  if (!str(n) || !/^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,119}$/.test(n)) return 'an attachment name is not a plain file name (letters, digits, spaces, . _ ( ) -; no folders)';
  if (n.includes('..')) return 'an attachment name has ".."';
  if (DEVICE.test(n)) return 'an attachment name names a device';
  return '';
}

function checkResult(r, at) {
  const p = [];
  if (!isObj(r)) return ['result ' + at + ' is not an object'];
  const claims = Object.keys(r).filter((k) => CLAIMS.includes(k));
  if (claims.length) p.push('a result cannot claim ' + claims.map((c) => '"' + c + '"').join(', ') + ': verification, build inclusion, installation, running state and status come only from Lattice Aspect');
  for (const k of Object.keys(r)) if (!RESULT_KEYS.includes(k) && !CLAIMS.includes(k)) p.push('unknown field "' + k.slice(0, 40) + '"');
  if (!str(r.resultId) || !/^[A-Za-z0-9:_.-]{1,80}$/.test(r.resultId)) p.push('resultId: 1 to 80 letters, digits or :_.-');
  else if (/^example/i.test(r.resultId)) p.push('resultId: this is the example result; write your own with its own resultId');
  if (!str(r.issueId) || !ID.test(r.issueId)) p.push('issueId: not an id');
  if (r.key !== undefined && (!str(r.key) || !/^[A-Z][A-Z0-9]{1,7}-\\d{1,7}$/.test(r.key))) p.push('key: not an issue key');
  if (!Number.isInteger(r.baseRevision) || r.baseRevision < 1) p.push('baseRevision: the issue revision the bundle carried (a whole number from 1)');
  if (!OUTCOMES.includes(r.outcome)) p.push('outcome: one of ' + OUTCOMES.join(', '));
  if (!filled(r.summary, L.summary)) p.push('summary: required, at most ' + L.summary + ' characters');
  for (const [k, max] of [['cause', L.technical], ['limitations', L.text], ['proposedVerification', L.text], ['releaseNote', L.releaseNote], ['technical', L.technical]]) if (!optText(r[k], max)) p.push(k + ': text of at most ' + max + ' characters');
  if (r.changes !== undefined) {
    if (!Array.isArray(r.changes) || r.changes.length > L.changes) p.push('changes: a list of at most ' + L.changes);
    else r.changes.forEach((c, i) => {
      const w = 'changes.' + i + ': ';
      if (!isObj(c)) return p.push(w + 'not an object');
      if (c.kind === 'commit') { if (!str(c.sha) || !HEX.test(c.sha)) p.push(w + 'sha: a lower-case hexadecimal commit'); if (!optText(c.summary, 300)) p.push(w + 'summary: at most 300 characters'); if (Object.keys(c).some((k) => !['kind', 'sha', 'summary'].includes(k))) p.push(w + 'unknown field'); }
      else if (c.kind === 'file') { const why = pathProblem(c.path); if (why) p.push(w + 'unsafe path: ' + why); if (!optText(c.summary, 300)) p.push(w + 'summary: at most 300 characters'); if (Object.keys(c).some((k) => !['kind', 'path', 'summary'].includes(k))) p.push(w + 'unknown field'); }
      else if (c.kind === 'manual') { if (!filled(c.text, 1000)) p.push(w + 'text: required, at most 1000 characters'); if (Object.keys(c).some((k) => !['kind', 'text'].includes(k))) p.push(w + 'unknown field'); }
      else p.push(w + 'kind: commit, file or manual');
    });
  }
  if (r.source !== undefined) {
    const s = r.source;
    if (!isObj(s)) p.push('source: an object');
    else {
      if (Object.keys(s).some((k) => !['commit', 'dirty', 'fingerprint'].includes(k))) p.push('source: only commit, dirty and fingerprint');
      if (s.commit !== undefined && (!str(s.commit) || !HEX.test(s.commit))) p.push('source.commit: a lower-case hexadecimal commit');
      if (s.dirty !== undefined && typeof s.dirty !== 'boolean') p.push('source.dirty: true or false');
      if (s.fingerprint !== undefined && (!str(s.fingerprint) || !/^[A-Za-z0-9:_-]{8,160}$/.test(s.fingerprint))) p.push('source.fingerprint: 8 to 160 letters, digits or :_-');
    }
  }
  if (r.checks !== undefined) {
    if (!Array.isArray(r.checks) || r.checks.length > L.checks) p.push('checks: a list of at most ' + L.checks);
    else r.checks.forEach((c, i) => {
      if (!isObj(c) || !filled(c.command, L.command) || !filled(c.result, L.result) || typeof c.passed !== 'boolean' || Object.keys(c).some((k) => !['command', 'result', 'passed'].includes(k))) p.push('checks.' + i + ': { command, result, passed } with text of at most ' + L.command + ' and ' + L.result + ' characters');
    });
  }
  if (r.evidenceRefs !== undefined && (!Array.isArray(r.evidenceRefs) || r.evidenceRefs.length > L.evidenceRefs || r.evidenceRefs.some((e) => !str(e) || !ID.test(e)))) p.push('evidenceRefs: at most ' + L.evidenceRefs + ' evidence ids from bundle.json');
  if (r.attachments !== undefined) {
    if (!Array.isArray(r.attachments) || r.attachments.length > L.attachments) p.push('attachments: a list of at most ' + L.attachments);
    else r.attachments.forEach((a, i) => {
      const w = 'attachments.' + i + ': ';
      if (!isObj(a)) return p.push(w + 'not an object');
      const why = nameProblem(a.name); if (why) p.push(w + 'unsafe name: ' + why);
      if (!['test-output', 'log-excerpt', 'message-excerpt'].includes(a.kind)) p.push(w + 'kind: test-output, log-excerpt or message-excerpt');
      if (!filled(a.text, L.attachmentChars)) p.push(w + 'text: required, at most ' + L.attachmentChars + ' characters');
      if (Object.keys(a).some((k) => !['name', 'kind', 'text'].includes(k))) p.push(w + 'unknown field');
    });
  }
  return p;
}

export function validate(raw, bundle) {
  const problems = [];
  if (Buffer.byteLength(raw) > L.bytes) return { problems: ['the file is larger than ' + L.bytes + ' bytes'], results: [] };
  let d;
  try { d = JSON.parse(raw); } catch { return { problems: ['the file is not JSON'], results: [] }; }
  if (!isObj(d)) return { problems: ['the file is not a JSON object'], results: [] };
  if (d.format !== '${RESULT_FORMAT}') return { problems: ['format must be "${RESULT_FORMAT}"'], results: [] };
  if (d.version !== ${RESULT_VERSION}) return { problems: ['unsupported schema version ' + JSON.stringify(d.version) + '; this validator reads version ${RESULT_VERSION}'], results: [] };
  for (const k of Object.keys(d)) if (!HEAD_KEYS.includes(k)) problems.push('unknown top-level field "' + k.slice(0, 40) + '"');
  if (!str(d.bundleId) || !/^bnd_[A-Za-z0-9_-]{6,80}$/.test(d.bundleId)) problems.push('bundleId: the bundle id from bundle.json');
  if (!str(d.projectId) || !/^[A-Za-z0-9_-]{1,160}$/.test(d.projectId)) problems.push('projectId: the project id from bundle.json');
  if (!isObj(d.author) || !filled(d.author.label, 120) || (d.author.id !== undefined && !optText(d.author.id, 120)) || Object.keys(d.author).some((k) => k !== 'label' && k !== 'id')) problems.push('author: { "label": who wrote this, at most 120 characters }');
  if (!Array.isArray(d.results) || !d.results.length || d.results.length > L.results) problems.push('results: a list of 1 to ' + L.results + ' results');
  if (problems.length) return { problems, results: [] };
  if (bundle) {
    if (d.bundleId !== bundle.bundleId) problems.push('bundleId does not match bundle.json (' + bundle.bundleId + ')');
    if (d.projectId !== bundle.project?.id) problems.push('projectId does not match bundle.json (' + bundle.project?.id + ')');
  }
  const seen = new Map();
  const results = d.results.map((r, i) => {
    const p = checkResult(r, i + 1);
    if (isObj(r) && str(r.resultId)) { if (seen.has(r.resultId)) p.push('resultId "' + r.resultId + '" is used twice'); else seen.set(r.resultId, i); }
    if (bundle && isObj(r)) {
      const issue = (bundle.issues || []).find((x) => x.issueId === r.issueId);
      if (!issue) p.push('issueId ' + r.issueId + ' is not in bundle.json');
      else {
        if (r.key !== undefined && r.key !== issue.key) p.push('key ' + r.key + ' does not match ' + issue.key);
        if (r.baseRevision !== issue.revision) p.push('baseRevision ' + r.baseRevision + ' is not the revision the bundle carried (' + issue.revision + ')');
        for (const e of Array.isArray(r.evidenceRefs) ? r.evidenceRefs : []) if (!(issue.evidence || []).some((x) => x.evidenceId === e)) p.push('evidenceRefs: ' + e + ' is not evidence this bundle carried for ' + issue.key);
      }
    }
    return { index: i, resultId: isObj(r) ? r.resultId : undefined, problems: p };
  });
  return { problems, results };
}

const isMain = !!process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isMain) {
  const args = process.argv.slice(2);
  const file = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--bundle');
  if (!file) { console.error('Usage: node validate-result.mjs <result.json> [--bundle <bundle.json>]'); process.exit(2); }
  let raw, bundle;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { console.error('Could not read ' + file + ': ' + e.message); process.exit(2); }
  const at = args.indexOf('--bundle');
  const bundleFile = at >= 0 ? args[at + 1] : path.join(path.dirname(fileURLToPath(import.meta.url)), 'bundle.json');
  if (bundleFile && fs.existsSync(bundleFile)) { try { bundle = JSON.parse(fs.readFileSync(bundleFile, 'utf8')); } catch { console.error('Could not read ' + bundleFile); process.exit(2); } }
  const out = validate(raw, bundle);
  const bad = out.problems.length + out.results.filter((r) => r.problems.length).length;
  for (const p of out.problems) console.log('file: ' + p);
  for (const r of out.results) for (const p of r.problems) console.log('result ' + (r.index + 1) + (r.resultId ? ' (' + r.resultId + ')' : '') + ': ' + p);
  if (bad) { console.log('INVALID: ' + bad + ' problem area(s).' + (bundle ? '' : ' (bundle.json was not found, so ids and revisions were not checked against it.)')); process.exit(1); }
  console.log('VALID: ' + out.results.length + ' result(s)' + (bundle ? ', checked against bundle.json.' : '. bundle.json was not found, so ids and revisions were not checked against it.'));
  process.exit(0);
}
`;

/** The result file's JSON Schema (draft 2020-12): documentation for the agent; validate-result.mjs enforces the rules. */
export function resultJsonSchema(): unknown {
  const textOf = (max: number) => ({ type: 'string', maxLength: max });
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: `${RESULT_FORMAT}/v${RESULT_VERSION}`,
    title: `Lattice Aspect issue results, version ${RESULT_VERSION}`,
    description: 'Structured results for the issues of one Lattice Aspect bundle. A result reports what was done; it never says an issue is verified, built, installed, running or closed: Lattice Aspect decides those from its own records.',
    type: 'object', additionalProperties: false, required: ['format', 'version', 'bundleId', 'projectId', 'author', 'results'],
    properties: {
      format: { const: RESULT_FORMAT }, version: { const: RESULT_VERSION },
      bundleId: { type: 'string', pattern: '^bnd_[A-Za-z0-9_-]{6,80}$', description: 'bundle.json bundleId' },
      projectId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,160}$', description: 'bundle.json project.id' },
      author: { type: 'object', additionalProperties: false, required: ['label'], properties: { label: textOf(120), id: textOf(120) }, description: 'Who wrote these results (kept as the claimed author, apart from whoever imports them).' },
      results: {
        type: 'array', minItems: 1, maxItems: BUNDLE_LIMITS.results,
        items: {
          type: 'object', additionalProperties: false, required: ['resultId', 'issueId', 'baseRevision', 'outcome', 'summary'],
          properties: {
            resultId: { type: 'string', pattern: '^[A-Za-z0-9:_.-]{1,80}$', description: 'Your own stable id for this result (never starting with "example"). Importing the same result again has no further effect.' },
            issueId: { type: 'string', description: 'bundle.json issues[].issueId' },
            key: { type: 'string', description: 'bundle.json issues[].key (optional; must match)' },
            baseRevision: { type: 'integer', minimum: 1, description: 'bundle.json issues[].revision: the revision your work started from' },
            outcome: { enum: [...RESULT_OUTCOMES], description: 'fixed records a fix report (the issue moves to Testing, never further); the others keep an imported note and change no status' },
            summary: { ...textOf(ISSUE_LIMITS.summary), minLength: 1 },
            cause: textOf(ISSUE_LIMITS.technical),
            changes: { type: 'array', maxItems: ISSUE_LIMITS.changes, items: { oneOf: [
              { type: 'object', additionalProperties: false, required: ['kind', 'sha'], properties: { kind: { const: 'commit' }, sha: { type: 'string', pattern: '^[a-f0-9]{7,64}$' }, summary: textOf(300) } },
              { type: 'object', additionalProperties: false, required: ['kind', 'path'], properties: { kind: { const: 'file' }, path: { type: 'string', maxLength: 400, description: 'relative to the project, / between folders, no ".."' }, summary: textOf(300) } },
              { type: 'object', additionalProperties: false, required: ['kind', 'text'], properties: { kind: { const: 'manual' }, text: { ...textOf(1000), minLength: 1 } } },
            ] } },
            source: { type: 'object', additionalProperties: false, properties: { commit: { type: 'string', pattern: '^[a-f0-9]{7,64}$' }, dirty: { type: 'boolean' }, fingerprint: { type: 'string', pattern: '^[A-Za-z0-9:_-]{8,160}$' } }, description: 'The exact source your fix is on' },
            checks: { type: 'array', maxItems: ISSUE_LIMITS.checks, items: { type: 'object', additionalProperties: false, required: ['command', 'result', 'passed'], properties: { command: { ...textOf(ISSUE_LIMITS.command), minLength: 1 }, result: { ...textOf(ISSUE_LIMITS.result), minLength: 1 }, passed: { type: 'boolean' } } }, description: 'Checks you ran: kept as an imported report, never as verification' },
            limitations: textOf(ISSUE_LIMITS.text), proposedVerification: textOf(ISSUE_LIMITS.text),
            releaseNote: { ...textOf(ISSUE_LIMITS.releaseNote), description: 'User-facing text for the release notes (used only while the issue has none)' },
            technical: textOf(ISSUE_LIMITS.technical),
            evidenceRefs: { type: 'array', maxItems: BUNDLE_LIMITS.evidenceRefs, items: { type: 'string' }, description: 'Evidence ids from bundle.json your result relies on' },
            attachments: { type: 'array', maxItems: BUNDLE_LIMITS.attachments, items: { type: 'object', additionalProperties: false, required: ['name', 'kind', 'text'], properties: { name: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,119}$' }, kind: { enum: ['test-output', 'log-excerpt', 'message-excerpt'] }, text: { ...textOf(BUNDLE_LIMITS.attachmentChars), minLength: 1 } } }, description: 'Text you want kept with the issue (test output, a log excerpt)' },
          },
          not: { anyOf: FORBIDDEN_RESULT_CLAIMS.map((k) => ({ required: [k] })) },
        },
      },
    },
  };
}

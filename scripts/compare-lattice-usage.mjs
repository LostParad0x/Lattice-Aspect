// Compare two deliberately exported, redacted single-turn receipts. This script never launches a CLI.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

const label = z.string().trim().min(1).max(120);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const matched = z.object({
  runtime: z.enum(['claude', 'codex', 'gemini', 'grok', 'cursor', 'opencode', 'hermes', 'strata']),
  cliVersion: label, model: label, reasoning: label, billingBasis: label,
  // Hash ordered, effective runtime definitions, including descriptions and schemas. Sort only object keys.
  latticeToolsSha256: digest, nativeToolsSha256: digest, commonSettingsSha256: digest,
  promptSha256: digest, fixtureSha256: digest, startingCache: label,
}).strict();
const count = z.number().int().nonnegative().safe().optional();
const counters = z.object({
  input: count, cacheRead: count, cacheWrite: count, output: count, reasoning: count, total: count,
  reportedCostUsd: z.number().finite().nonnegative().optional(),
}).strict();
const receipt = z.object({
  version: z.literal(1), side: z.enum(['app', 'cli']), evidence: z.enum(['stand-in', 'runtime']),
  runId: label, fresh: z.literal(true), finished: z.literal(true), matched,
  firstCall: counters, wholeTurn: counters, modelCalls: z.number().int().positive().safe().optional(),
}).strict();

function difference(app, cli) {
  return app === undefined || cli === undefined ? null : app - cli;
}
function differences(app, cli) {
  return Object.fromEntries(Object.keys(counters.shape).map(key => [key, difference(app[key], cli[key])]));
}

export function compareUsage(appReceipt, cliReceipt) {
  const [app, cli] = [appReceipt, cliReceipt].map((value, i) => {
    const parsed = receipt.safeParse(value);
    if (!parsed.success) throw new Error('Invalid ' + (i ? 'CLI' : 'app') + ' receipt fields: ' + parsed.error.issues.map(issue => issue.path.join('.') || 'receipt').join(', '));
    return parsed.data;
  });
  if (app.side !== 'app' || cli.side !== 'cli' || app.runId === cli.runId) throw new Error('Supply distinct app and CLI turns in that order.');
  const mismatches = Object.keys(matched.shape).filter(key => app.matched[key] !== cli.matched[key]);
  if (app.evidence !== cli.evidence) mismatches.push('evidence');
  if (mismatches.length) return { status: 'unmatched', mismatches };
  const wholeTurn = differences(app.wholeTurn, cli.wholeTurn);
  const cost = wholeTurn.reportedCostUsd;
  const status = app.evidence === 'stand-in' ? 'fixture-only' : cost === null ? 'cost-unreported' : cost > 0 ? 'app-cost-higher' : 'app-cost-at-or-below-cli';
  return { status, runtime: app.matched.runtime, firstCall: differences(app.firstCall, cli.firstCall), wholeTurn, modelCalls: difference(app.modelCalls, cli.modelCalls) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const files = process.argv.slice(2);
    if (files.length !== 2) throw new Error('Pass two exported receipt JSON files, app first and native CLI second.');
    const [app, cli] = files.map(file => JSON.parse(readFileSync(file, 'utf8')));
    const result = compareUsage(app, cli);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.status === 'app-cost-at-or-below-cli' || result.status === 'fixture-only' ? 0 : 1;
  } catch (error) { console.error(error instanceof SyntaxError ? 'A receipt is not valid JSON.' : error.message); process.exitCode = 2; }
}

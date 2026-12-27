import { strict as assert } from 'node:assert';
import test from 'node:test';
import { compareUsage } from './compare-lattice-usage.mjs';

function pair() {
  const matched = { runtime: 'codex', cliVersion: 'fixture-1', model: 'fixture', reasoning: 'default', billingBasis: 'fixture metered USD', startingCache: 'cold' };
  for (const key of ['latticeToolsSha256', 'nativeToolsSha256', 'commonSettingsSha256', 'promptSha256', 'fixtureSha256']) matched[key] = 'a'.repeat(64);
  return ['app', 'cli'].map(side => ({ version: 1, side, runId: side + '-1', evidence: 'stand-in', fresh: true, finished: true, matched: { ...matched }, firstCall: { input: 121 }, wholeTurn: { input: 161, cacheRead: 42, output: 9 }, modelCalls: 2 }));
}

test('additional model calls and uncached input stay visible even with identical schemas', () => {
  const [app, cli] = pair();
  app.modelCalls++;
  app.wholeTurn.input += 23;
  const result = compareUsage(app, cli);
  assert.equal(result.status, 'fixture-only');
  assert.equal(result.modelCalls, 1);
  assert.equal(result.firstCall.input, 0);
  assert.equal(result.wholeTurn.input, 23);
  assert.equal(result.wholeTurn.reportedCostUsd, null);
});
test('different effective tools or cache conditions invalidate a pair', () => {
  const [app, cli] = pair();
  cli.matched.latticeToolsSha256 = 'b'.repeat(64);
  cli.matched.startingCache = 'warm';
  assert.deepEqual(compareUsage(app, cli), { status: 'unmatched', mismatches: ['latticeToolsSha256', 'startingCache'] });
});
test('only two runtime totals can support a monetary verdict', () => {
  const [app, cli] = pair();
  app.evidence = cli.evidence = 'runtime';
  app.wholeTurn.reportedCostUsd = 0;
  assert.equal(compareUsage(app, cli).status, 'cost-unreported');
  cli.wholeTurn.reportedCostUsd = 0;
  assert.equal(compareUsage(app, cli).status, 'app-cost-at-or-below-cli');
  app.wholeTurn.reportedCostUsd = 0.1;
  assert.equal(compareUsage(app, cli).status, 'app-cost-higher');
  cli.evidence = 'stand-in';
  assert.equal(compareUsage(app, cli).status, 'unmatched');
});
test('replayed, incomplete and malformed evidence is rejected', () => {
  const [app, cli] = pair();
  assert.throws(() => compareUsage(app, app));
  assert.throws(() => compareUsage({ ...app, finished: false }, cli));
  assert.throws(() => compareUsage({ ...app, wholeTurn: { input: -1 } }, cli));
});

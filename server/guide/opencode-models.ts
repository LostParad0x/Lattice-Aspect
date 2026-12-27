import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AppContext } from '../app.js';
import { nativeOpenCodeModel } from '../../shared/guide.js';
import { locateFromConfig } from '../agents/managed/runtime-detection.js';
import { openCodeDiscoveryArgs } from '../agents/managed/runtime-contract.js';
import { openCodeTrustedEnvironment } from '../agents/managed/opencode.js';
import { directNativeBinaryProblem, runCli, type CliResult } from '../providers/common.js';
import { coded } from '../lib/http.js';

export function guideOpenCodeModels(accounts: CliResult, catalog: CliResult) {
  let connected: Set<string> | undefined;
  if (accounts.ok && !accounts.timedOut) {
    try {
      const rows: unknown = JSON.parse(accounts.stdout);
      if (Array.isArray(rows) && rows.every(r => typeof r?.id === 'string' && Array.isArray(r.connections))) {
        connected = new Set(rows.filter(r => r.connections.length > 0).map(r => r.id));
      }
    } catch { /* An unknown account listing does not disqualify a user's own model. */ }
  }
  if (!catalog.ok || catalog.timedOut) throw coded('OpenCode could not list its models. Check again or enter the provider/model you use in OpenCode.', 'UNAVAILABLE');
  const ids = [...new Set(catalog.stdout.split(/\r?\n/).map(row => row.trim()).filter(nativeOpenCodeModel))];
  return { models: ids.map(id => ({ id, connected: connected?.has(id.split('/')[0]!) ?? null })).sort((a, b) => Number(b.connected) - Number(a.connected) || a.id.localeCompare(b.id)).slice(0, 2000) };
}

/** Called only by a local owner who opens native Trusted model choices. No session, login or prompt is submitted. */
export async function readGuideOpenCodeModels(ctx: AppContext) {
  const { bin } = await locateFromConfig(ctx)('opencode', { fresh: true });
  if (!bin || directNativeBinaryProblem(bin, 'OpenCode')) throw coded('Choose the native OpenCode executable first.', 'UNAVAILABLE');
  const cwd = await mkdtemp(path.join(tmpdir(), 'lattice-opencode-models-'));
  const opts = { cwd, timeoutMs: 8_000, env: openCodeTrustedEnvironment(undefined) };
  try {
    const accounts = await runCli(bin, openCodeDiscoveryArgs('accounts'), opts);
    const models = await runCli(bin, openCodeDiscoveryArgs('models'), opts);
    return guideOpenCodeModels(accounts, models);
  } finally { await rmdir(cwd).catch(() => undefined); }
}

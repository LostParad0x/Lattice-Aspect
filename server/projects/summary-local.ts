import { coded } from '../lib/http.js';
import { completeOnce, listModels, localEndpoint } from '../agents/managed/local-client.js';
import { summarySystem } from './summary.js';
import { DEFAULT_STRATA_URL, type AppConfig } from '../config.js';

/**
 * "Where it stands" written by the Local runtime (WP11, 2026-11-04): "jobs": { "summaries": "local" } in
 * data/config.json. The same system prompt and request as the Claude run, sent to the Strata server with no tools; the
 * reply is read by the same strict parser. The model is the first one the server lists (it serves one at a time).
 */
export async function localSummary(config: Pick<AppConfig, 'local'>, prompt: string, timeoutMs: number): Promise<{ text: string; durationMs: number; model: string }> {
  const e = localEndpoint(config.local?.strataUrl ?? DEFAULT_STRATA_URL, config.local?.keyEnv ?? 'STRATA_API_KEY');
  const model = (await listModels(e))[0]?.id;
  if (!model) throw coded(`Strata at ${e.host} has no model loaded, so no summary can be written.`, 'UNAVAILABLE');
  const r = await completeOnce(e, { model, system: summarySystem(), prompt }, timeoutMs);
  return { ...r, model };
}

/** Which model the app's own summaries use: Claude unless the config says local. */
export const summariesUse = (config: Pick<AppConfig, 'jobs'>): 'claude' | 'local' => (config.jobs?.summaries === 'local' ? 'local' : 'claude');

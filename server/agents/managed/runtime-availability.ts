import path from 'node:path';
import type { AppContext } from '../../app.js';
import { resolveBinary } from '../../providers/common.js';
import { defaultHermesBinary } from './hermes-binary.js';
import type { Backend } from '../../../shared/unified.js';

/** The runtimes `/api/managed/status` answers for: each with why a new agent cannot start on it now, or null. */
export const STATUS_RUNTIMES = ['codex', 'claude', 'antigravity', 'grok', 'opencode', 'local'] as const;
export type StatusRuntime = (typeof STATUS_RUNTIMES)[number];

/** Said when neither of Local's two runtimes has what it runs on; it starts with "Not set up" as the page's hint reads it. */
export const LOCAL_NOT_SET_UP = 'Not set up on this PC: no model server is set up in Local models, and Hermes was not found. Set one up in Local models first.';

/**
 * Every runtime's availability for the status route (2026-12-10). OpenCode and Local were missing, so the Swarm's New
 * agent always called them "Not set up on this PC". Each runtime answers what admission answers (`activation`); Local
 * also needs something to run on, read without a probe: a configured endpoint or a startable server in Local models
 * (Strata), or the Hermes program at its absolute path (one file check). A Hermes named by bare command name is not
 * looked up on PATH here, so it is not refused here; its New agent form says what is missing.
 */
export function managedAvailability(
  ctx: Pick<AppContext, 'config'> & Partial<Pick<AppContext, 'localProfiles'>>,
  activation: (provider: Backend) => string | undefined,
): Record<StatusRuntime, string | null> {
  const out = {} as Record<StatusRuntime, string | null>;
  for (const r of STATUS_RUNTIMES) out[r] = activation(r) ?? null;
  if (out.local === null && !localSetUp(ctx)) out.local = LOCAL_NOT_SET_UP;
  return out;
}

function localSetUp(ctx: Pick<AppContext, 'config'> & Partial<Pick<AppContext, 'localProfiles'>>): boolean {
  if ((ctx.config.local?.endpoints?.length ?? 0) > 0) return true;
  if ((ctx.localProfiles?.report().profiles ?? []).some((v) => v.profile.backend === 'llama-cpp' && v.startable)) return true;
  const hermes = ctx.config.providers.hermesBinary || defaultHermesBinary();
  return !path.isAbsolute(hermes) || !!resolveBinary(hermes);
}

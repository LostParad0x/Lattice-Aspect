import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AppContext } from '../app.js';
import { VAULT_WHO } from '../vault/types.js';

/** Two turns of agents the app runs, as a direct change's record names them. */
export const TURN_A = { id: 'ag_builder_0001', runtime: 'claude', title: 'Builder', actionId: 'act_turn_a' };
export const TURN_B = { id: 'ag_scout_00002', runtime: 'grok', title: 'Scout', actionId: 'act_turn_b' };
export type Turn = typeof TURN_A;
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/**
 * A change made while a Trusted agent's turn ran, recorded the way vault/direct-writes.ts records one: the note changed on
 * disk, the earlier version kept in the vault's history (content null for a note that did not exist), then
 * MemoryService.recordDirect, the real recording function. Tests only, in the test's own temporary vault.
 */
export function directChange(ctx: AppContext, vault: string, rel: string, change: 'changed' | 'created' | 'removed', text: string | null, turns: { during: Turn[]; by?: Turn[]; unfinished?: boolean }) {
  const abs = path.join(vault, ...rel.split('/'));
  const earlier = fs.existsSync(abs) ? fs.readFileSync(abs) : null;
  if (text === null) fs.rmSync(abs); else { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, text); }
  const replacedBy = text === null ? null : sha(Buffer.from(text));
  const version = ctx.vault.history!.capture(rel, { content: change === 'created' ? null : earlier, who: VAULT_WHO.app('direct-writes-test'), why: 'a Trusted turn', op: 'write', replacedBy });
  return ctx.memory.recordDirect({ path: rel, change, versionId: version.id, earlierHash: earlier ? sha(earlier) : null, replacedBy, during: turns.during, ...(turns.by ? { by: turns.by } : {}), ...(turns.unfinished ? { unfinished: true } : {}) });
}

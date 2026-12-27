import type { Context, Hono } from 'hono';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { isAppPage, PAGE_ONLY, trustedOrigin } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import { ownerOf } from '../trust/service.js';
import type { Principal } from '../../shared/trust.js';
import { VAULT_CHANGE_STATES, VAULT_CHANGES_LIMITS as L } from '../../shared/vault-changes.js';
import { VaultApprovals } from './approvals.js';
import { VaultChanges } from './changes.js';
import { sameKey } from '../lib/page-key.js';

/**
 * Vault changes' routes (owner, 2026-11-10; vault/changes.ts, shared/vault-changes.ts):
 *   GET  /api/vault/changes                      what waits, the notes to approve, and the changes the filter matches (state, agent, note, since, limit)
 *   GET  /api/vault/changes/note?path=           one note in Changes: the version before its unapproved changes, and the note now
 *   GET  /api/vault/changes/history              the approvals, discards, what he applied himself and what was undone, newest first
 *   GET  /api/vault/changes/history/:id?path=    one note of a History entry, before and after
 *   GET  /api/vault/changes/git                  the git repository the vault lies in: branch, upstream, ahead (read only)
 *   GET  /api/vault/changes/:id                  one change, before and after
 *   POST /api/vault/changes/approve              { notes: [{ path, hash, changes }], summary, description? }: one approval, and a commit when the vault is a git repository
 *   POST /api/vault/changes/approvals/:id/commit commit an approval git refused, or one the app ended before committing
 *   POST /api/vault/changes/discard              { path, hash, changes }: put a note back as it was before its unapproved changes
 *   POST /api/vault/changes/history/:id/discard  { path }: discard approved changes to a note, a new change on top
 *   POST /api/vault/changes/approvals/:id/index  set git's index for a commit's notes where another program held it
 *   POST /api/vault/changes/push                 { tip? }: plain `git push` to the branch's upstream, refused when the tip moved since he looked
 *   POST /api/vault/changes/proposals/:id/apply|reject|rebase   a proposal waiting for him
 *
 * The reads describe the owner's notes, so they answer only a request that holds what the app's own pages hold, as the
 * trust model's record does. Every change is the owner's own: the page key (the app's guard), the app's own Origin and
 * this start's approval token. Who acts is read from the listener, never from the request. The MCP gateway has no way
 * here, and an agent holds none of the three.
 */
const listQuery = z.object({
  state: z.enum([...VAULT_CHANGE_STATES, 'needs-you', 'unreviewed']).optional(),
  agent: z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/).optional(),
  note: z.string().min(1).max(300).optional(),
  since: z.string().max(40).refine((v) => Number.isFinite(Date.parse(v)), 'Not a time.').optional(),
  limit: z.coerce.number().int().min(1).max(L.rows).optional(),
}).strict();
const pathQuery = z.object({ path: z.string().min(1).max(1024) }).strict();
const historyQuery = z.object({ limit: z.coerce.number().int().min(1).max(L.history).optional() }).strict();
const historyNoteQuery = z.object({ path: z.string().min(1).max(1024).optional() }).strict();
const hash = z.string().regex(/^[a-f0-9]{64}$/).nullable();
const changeIds = z.array(z.string().min(1).max(200)).max(500).optional();
const approveSchema = z.object({ notes: z.array(z.object({ path: z.string().min(1).max(1024), hash, changes: changeIds }).strict()).min(1).max(L.approveNotes), summary: z.string().max(L.summary), description: z.string().max(L.description).optional() }).strict();
const discardSchema = z.object({ path: z.string().min(1).max(1024), hash, changes: changeIds }).strict();
const historyDiscardSchema = z.object({ path: z.string().min(1).max(1024) }).strict();
// the tip he was shown, a value to compare only: no remote, branch, refspec or flag is ever taken from the request
const pushSchema = z.object({ tip: z.string().regex(/^[0-9a-f]{7,64}$/).optional() }).strict();
const ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;

export function registerVaultChangeRoutes(api: Hono, ctx: AppContext): VaultChanges {
  const approvals = new VaultApprovals(ctx.config.dataDir);
  const changes = new VaultChanges({ memory: ctx.memory, vault: ctx.vault, approvals });
  const wrap = (fn: (c: Context) => unknown, need: 'page' | 'owner') => async (c: Context) => {
    try {
      if (!isAppPage(c, ctx)) throw coded(PAGE_ONLY, 'FORBIDDEN');
      if (need === 'owner' && (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken))) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
      return c.json(await fn(c));
    } catch (error) { return fail(c, error); }
  };
  const owner = (c: Context): Principal => {
    const who = ownerOf(c.get('listener'));
    if (!who) throw coded(PAGE_ONLY, 'FORBIDDEN');
    return who;
  };
  const query = <S extends z.ZodTypeAny>(c: Context, schema: S): z.output<S> => {
    const parsed = schema.safeParse(c.req.query());
    if (!parsed.success) throw coded('Validation failed', 'BAD_REQUEST', { issues: parsed.error.issues.map((i) => `${i.path.join('.') || '<query>'}: ${i.message}`) });
    return parsed.data;
  };
  const id = (c: Context) => { const v = c.req.param('id') ?? ''; if (!ID_RE.test(v)) throw coded('That change is not there.', 'NOT_FOUND'); return v; };
  const event = (type: string, entityId: string, summary: string, payload?: Record<string, unknown>) => ctx.store.appendEvent({ type, entityType: 'memory', entityId, actor: { kind: 'user', name: 'user' }, summary, ...(payload ? { payload } : {}) });

  // the static paths first, then the ones that name a change
  api.get('/vault/changes', wrap((c) => changes.view(query(c, listQuery)), 'page'));
  api.get('/vault/changes/note', wrap((c) => changes.noteDiff(query(c, pathQuery).path), 'page'));
  api.get('/vault/changes/history', wrap((c) => ({ entries: changes.history(query(c, historyQuery).limit) }), 'page'));
  api.get('/vault/changes/git', wrap(() => changes.gitState(), 'page'));
  api.get('/vault/changes/history/:id', wrap((c) => changes.historyDiff(id(c), query(c, historyNoteQuery).path), 'page'));
  api.get('/vault/changes/:id', wrap((c) => changes.changeDiff(id(c)), 'page'));

  api.post('/vault/changes/approve', wrap(async (c) => {
    const input = await body(c, approveSchema);
    const res = await changes.approveAndCommit(owner(c), input);
    const a = res.approval;
    event('vault.changes.approved', a.id, `Approved changes to ${a.notes.length} note${a.notes.length === 1 ? '' : 's'}: ${a.summary}`.slice(0, 300), { notes: a.notes.map((n) => n.path), commit: a.commit ? { state: a.commit.state, ...(a.commit.state === 'committed' ? { hash: a.commit.hash } : {}) } : null });
    return res;
  }, 'owner'));
  api.post('/vault/changes/approvals/:id/commit', wrap(async (c) => {
    const res = await changes.commitApproval(owner(c), id(c));
    event('vault.changes.committed', res.approval.id, `Approval committed again: ${res.approval.commit?.state ?? 'not committed'}`, { commit: res.approval.commit?.state ?? null });
    return res;
  }, 'owner'));
  api.post('/vault/changes/discard', wrap(async (c) => {
    const input = await body(c, discardSchema);
    const res = await changes.discard(owner(c), input);
    event('vault.changes.discarded', res.discard.id, `Discarded ${res.discard.undone.length} change${res.discard.undone.length === 1 ? '' : 's'} to ${res.discard.path}`, { undone: res.discard.undone });
    return res;
  }, 'owner'));
  api.post('/vault/changes/history/:id/discard', wrap(async (c) => {
    const input = await body(c, historyDiscardSchema);
    const res = changes.discardApproved(owner(c), id(c), input.path);
    event('vault.changes.discarded', res.discard.id, `Discarded approved changes to ${res.discard.path}`, { undone: res.discard.undone, approval: res.discard.fromApproval });
    return res;
  }, 'owner'));
  api.post('/vault/changes/approvals/:id/index', wrap(async (c) => {
    const res = await changes.finishCommitIndex(owner(c), id(c));
    event('vault.changes.index', res.approval.id, `Git's index finished for an approval: ${res.left.length ? `${res.left.length} left` : 'done'}`);
    return res;
  }, 'owner'));
  api.post('/vault/changes/push', wrap(async (c) => {
    const input = await body(c, pushSchema);
    const res = await changes.push(owner(c), input.tip);
    event('vault.changes.pushed', 'vault', res.ok ? 'Vault pushed to its upstream' : res.moved ? 'Vault push refused: new commits since he looked' : 'Vault push refused by git', { ok: res.ok, ...(res.moved ? { moved: true } : {}) });
    return res;
  }, 'owner'));

  // a proposal waiting for him: applied (approved first when it was only proposed), rejected or re-based, as Memory review does
  api.post('/vault/changes/proposals/:id/apply', wrap((c) => {
    owner(c);
    const pid = id(c), p = ctx.memory.get(pid);
    if (p.status === 'proposed') ctx.memory.review(pid, 'approved', 'Approved in Note changes.');
    else if (p.status !== 'approved') throw coded(p.status === 'stale' ? 'The note changed under this proposal. Re-base it onto the note as it is now, then apply it.' : `This proposal is ${p.status}, so it cannot be applied.`, 'CONFLICT');
    const res = ctx.memory.apply(pid, 'canonical');
    event('memory.applied', pid, `Memory proposal applied to canonical vault: ${res.proposal.targetNotePath}`, { writtenPath: res.writtenPath, historyPath: res.historyPath, from: 'vault-changes' });
    return res;
  }, 'owner'));
  api.post('/vault/changes/proposals/:id/reject', wrap((c) => {
    owner(c);
    const p = ctx.memory.review(id(c), 'rejected', 'Rejected in Note changes.');
    event('memory.rejected', p.id, `Memory proposal rejected: ${p.targetNotePath}`);
    return p;
  }, 'owner'));
  api.post('/vault/changes/proposals/:id/rebase', wrap((c) => { owner(c); return ctx.memory.rebase(id(c)); }, 'owner'));
  return changes;
}

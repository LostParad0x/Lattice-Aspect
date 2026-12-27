import { describe, expect, it } from 'vitest';
import { redactSecrets } from '../../../../shared/collab/agents.js';
import type { RoomRows } from '../../store/room-rows.js';
import { buildRunContext, sharedProjectTools } from '../context.js';
import type { RunRecord } from '../model.js';

/**
 * A shared run's context (package 5A): a new conversation per run and attempt; permitted history only from the run's scope
 * or the whole project; typed project actions only, narrowed for discussion; nothing that looks like a credential leaves
 * the executor in a receipt. Pure: no process, network or file.
 */

const DEVICE = '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo';
const PERSON = `pid1_${'A'.repeat(43)}`;
const run = (over: Partial<RunRecord> = {}): RunRecord => ({
  runId: `run_${'1'.repeat(32)}`, operationId: `op_${'2'.repeat(32)}`, attempt: 2, agent: { personId: PERSON, deviceId: DEVICE, localAgentId: 'alpha' }, requester: PERSON, requestedBy: null,
  category: 'research', scopeId: 'scope_a', taskId: null, expectedTaskRevision: null, dependsOn: [], source: { kind: 'none', ref: null, hash: null }, brief: 'Find it.',
  budget: { turns: 5 }, output: { kind: 'conversation', id: 'main' }, initiating: { kind: 'message', id: `${DEVICE}:m1111111` }, discussionOnly: false, parentRunId: null, hop: 0,
  grantId: null, authority: { incarnationId: 'inc_x', epoch: 1 }, idempotent: false, status: 'starting', cancelRequested: false, cancellation: null, reason: null, result: null,
  outputHash: null, externalId: null, usage: null, receipts: [], receiptCount: 0, revision: 2, createdAt: 0, updatedAt: 0, ...over,
});
const rows = (scope: string) => ({ get: (kind: string, id: string) => (kind === 'message' ? { id, scope, author: PERSON, deleted: false, body: JSON.stringify({ body: 'Where is the almanac?' }) } : null) }) as unknown as RoomRows;

describe('a shared run\'s context', () => {
  it('is a fresh conversation for the run and attempt, with history only from the run\'s scope or the whole project', { timeout: 10_000 }, () => {
    const inScope = buildRunContext({ projectId: `sp_${'0'.repeat(32)}`, run: run(), terms: null, room: rows('scope_a') });
    expect(inScope).toMatchObject({ fresh: true, conversationKey: `shared-run:sp_${'0'.repeat(32)}:run_${'1'.repeat(32)}:2`, vault: 'owner-only' });
    expect(inScope.history.map((h) => h.body)).toEqual(['Where is the almanac?']);
    expect(buildRunContext({ projectId: `sp_${'0'.repeat(32)}`, run: run(), terms: null, room: rows('project') }).history).toHaveLength(1);
    // a message in another (restricted) scope never reaches a run in this one
    expect(buildRunContext({ projectId: `sp_${'0'.repeat(32)}`, run: run(), terms: null, room: rows('scope_secret') }).history).toEqual([]);
  });

  it('offers typed project actions only, and a discussion only replies', { timeout: 10_000 }, () => {
    for (const c of ['discussion', 'research', 'editing', 'deploy'] as const) expect(sharedProjectTools(c, false).every((t) => /^project\./.test(t))).toBe(true);
    expect(sharedProjectTools('editing', true)).not.toContain('project.document.suggest');
    expect(sharedProjectTools('editing', false)).toContain('project.document.suggest');
  });

  it('redacts what looks like a credential', { timeout: 10_000 }, () => {
    const text = 'key sk-ant-abcdefghijklmnop1234 token: ghp_abcdefghijklmnopqrstuvwxyz12 password=hunter2hunter2 Authorization: Bearer abc.def';
    const out = redactSecrets(text);
    for (const secret of ['sk-ant-abcdefghijklmnop1234', 'ghp_abcdefghijklmnopqrstuvwxyz12', 'hunter2hunter2']) expect(out).not.toContain(secret);
    expect(redactSecrets('No secrets in this line.')).toBe('No secrets in this line.');
  });
});

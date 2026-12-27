import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { NO_REPLY, NO_REPLY_RE, parseRecipients, type Room, type RoomDelivery, type RoomMessage } from '../../shared/rooms.js';
import type { AllowedBackend } from '../../shared/runtime-contract-v2.js';
import { readLatticeSchemaMarker } from '../db/data-schema.js';
import { LatticeDb } from '../db/lattice-db.js';
import {
  CollaborationError,
  GroupCollaborationEngine,
  compareRoomsWithShadow,
  importLegacyRoomsState,
  prepareRoomsShadowBackup,
  verifyRoomsSemanticEquivalence,
  type LegacyRoomsStateLike,
} from './rooms-sqlite.js';
import { RoomsShadowAdapter, buildRoomShadowSnapshot } from './rooms-shadow-adapter.js';
import { auditMentionMasking, stripCodeAndQuotesForMentions } from './rooms-ast-mentions.js';

const tempDirs: string[] = [];
const openDbs: LatticeDb[] = [];

function setupEnv(): { dir: string; db: LatticeDb; engine: GroupCollaborationEngine } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-rooms-sqlite-'));
  tempDirs.push(dir);
  const db = LatticeDb.open(dir);
  openDbs.push(db);
  const engine = new GroupCollaborationEngine(db);
  return { dir, db, engine };
}

function seedAgent(
  db: LatticeDb,
  agent: {
    id: string;
    handle: string;
    provider?: AllowedBackend;
    status?: 'active' | 'paused' | 'archived' | 'tombstoned';
  },
): void {
  const ts = '2026-12-03T01:00:00.000Z';
  const status = agent.status ?? 'active';
  db.rawDb
    .prepare(
      `INSERT INTO agents (
        id, handle, display_name, hue, persona, role_defaults_json, trust_tier, preferred_provider,
        preferred_account_id, preferred_host_id, status, config_version, created_at, updated_at, archived_at, tombstoned_at
      ) VALUES (?, ?, ?, 180, '', '{"role":"review","policy":"review","network":"off"}', 'standard', ?, NULL, NULL, ?, 1, ?, ?, ?, ?)`,
    )
    .run(
      agent.id,
      agent.handle,
      agent.handle,
      agent.provider ?? 'claude',
      status,
      ts,
      ts,
      status === 'archived' ? ts : null,
      status === 'tombstoned' ? ts : null,
    );
}

function expectCollabCode(fn: () => unknown, code: CollaborationError['code']): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(CollaborationError);
  expect((caught as CollaborationError).code).toBe(code);
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore teardown errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe('GroupCollaborationEngine (CP-3.3)', () => {
  it('supports transactional CRUD for conversations, threads, monotonic messages, atomic rollback, and sequential vs concurrent outbox ordering', () => {
    const { db, engine } = setupEnv();
    seedAgent(db, { id: 'agent_claude', handle: 'claude', provider: 'claude' });
    seedAgent(db, { id: 'agent_codex', handle: 'codex', provider: 'codex' });

    const created = engine.createConversation({
      id: 'conv_main',
      projectId: 'proj_alpha',
      title: 'Architecture Room',
      participantAgentIds: ['agent_claude', 'agent_codex'],
      floor: 'open',
      ordering: 'sequential',
      maxAgentHops: 4,
      maxFanoutPerTurn: 8,
    });
    expect(created.conversation.id).toBe('conv_main');
    expect(created.conversation.openFloor).toBe(true);
    expect(created.meta.floor).toBe('open');
    expect(created.meta.ordering).toBe('sequential');
    expect(created.meta.maxAgentHops).toBe(4);
    expect(created.meta.maxFanoutPerTurn).toBe(8);

    // Atomic rollback if fault occurs before commit: zero message, zero reservation, zero outbox row.
    expect(() =>
      engine.postMessage({
        conversationId: 'conv_main',
        operationId: 'op-crash-before-commit',
        authorKind: 'human',
        authorId: 'user',
        body: '@claude @codex check this',
        onBeforeCommit: () => {
          throw new Error('simulated crash pre-commit');
        },
      }),
    ).toThrow('simulated crash pre-commit');

    expect(engine.listMessages('conv_main')).toHaveLength(0);
    expect(engine.listReservations('conv_main')).toHaveLength(0);
    expect(engine.outbox.listByScope('conv:conv_main')).toHaveLength(0);
    expect(engine.getConversation('conv_main')!.conversation.lastSeq).toBe(0);

    // Commit succeeds atomically with monotonic seq = 1 and both reservations + outbox items.
    const post1 = engine.postMessage({
      conversationId: 'conv_main',
      operationId: 'op-msg-1',
      authorKind: 'human',
      authorId: 'user',
      body: '@claude @codex review design',
    });
    expect(post1.idempotentReplay).toBe(false);
    expect(post1.message.seq).toBe(1);
    expect(post1.reservations).toHaveLength(2);
    expect(post1.outboxItems).toHaveLength(2);
    expect(post1.outboxItems.every((o) => o.kind === 'conversation_delivery' && o.orderingScope === 'conv:conv_main')).toBe(true);

    // Thread CRUD bound to seq 1.
    const thread = engine.createThread({
      id: 'thread_design',
      conversationId: 'conv_main',
      parentMessageSeq: 1,
      title: 'Follow-up thread',
    });
    expect(thread.status).toBe('open');
    expect(engine.listThreads('conv_main')).toHaveLength(1);

    // Sequential ordering: only one agent can claim at a time inside conv:conv_main.
    const firstClaim = engine.claimNextTurn({ leaseOwner: 'worker-1', leaseMs: 30_000, conversationId: 'conv_main' });
    expect(firstClaim?.reservation.agentId).toBe('agent_claude');
    expect(firstClaim?.reservation.state).toBe('dispatched');
    const blockedSecondClaim = engine.claimNextTurn({ leaseOwner: 'worker-2', leaseMs: 30_000, conversationId: 'conv_main' });
    expect(blockedSecondClaim).toBeUndefined();

    // Settling first turn unblocks second turn in sequential order.
    const settled1 = engine.settleTurn({
      reservationId: firstClaim!.reservation.id,
      outcome: 'finished',
      replyText: 'Looks solid.',
      leaseOwner: 'worker-1',
    });
    expect(settled1.replyMessage?.seq).toBe(2);

    const secondClaim = engine.claimNextTurn({ leaseOwner: 'worker-2', leaseMs: 30_000, conversationId: 'conv_main' });
    expect(secondClaim?.reservation.agentId).toBe('agent_codex');

    // Concurrent ordering allows both agents to claim simultaneously on independent per-agent scopes.
    const concurrentConv = engine.createConversation({
      id: 'conv_parallel',
      title: 'Parallel Room',
      participantAgentIds: ['agent_claude', 'agent_codex'],
      floor: 'addressed',
      ordering: 'parallel',
    });
    expect(concurrentConv.meta.ordering).toBe('concurrent');
    engine.postMessage({
      conversationId: 'conv_parallel',
      operationId: 'op-par-1',
      authorKind: 'human',
      authorId: 'user',
      body: '@claude @codex run in parallel',
    });
    const claimA = engine.claimNextTurn({ leaseOwner: 'w-a', leaseMs: 30_000, conversationId: 'conv_parallel', agentId: 'agent_claude' });
    const claimB = engine.claimNextTurn({ leaseOwner: 'w-b', leaseMs: 30_000, conversationId: 'conv_parallel', agentId: 'agent_codex' });
    expect(claimA?.reservation.agentId).toBe('agent_claude');
    expect(claimB?.reservation.agentId).toBe('agent_codex');

    // Thread resolution & conversation archive.
    expect(engine.updateThreadStatus('thread_design', 'resolved').status).toBe('resolved');
    engine.archiveConversation('conv_parallel');
    expect(engine.listConversations().map((c) => c.conversation.id)).toEqual(['conv_main']);
    expect(engine.listConversations({ includeArchived: true })).toHaveLength(2);
    expectCollabCode(
      () =>
        engine.postMessage({
          conversationId: 'conv_parallel',
          operationId: 'op-after-archive',
          authorKind: 'human',
          authorId: 'user',
          body: '@claude hello',
        }),
      'ARCHIVED',
    );
  });

  it('preserves exact mention parity with shared/rooms.ts parseRecipients and NO_REPLY_RE (zero undecided expansions)', () => {
    const { db, engine } = setupEnv();
    seedAgent(db, { id: 'agent_claude', handle: 'claude', provider: 'claude' });
    seedAgent(db, { id: 'agent_codex', handle: 'codex', provider: 'codex' });
    seedAgent(db, { id: 'agent_paused', handle: 'gemini', provider: 'opencode', status: 'paused' });

    engine.createConversation({
      id: 'conv_addressed',
      title: 'Addressed Parity Room',
      participantAgentIds: ['agent_claude', 'agent_codex', 'agent_paused'],
      floor: 'addressed',
      defaultRecipients: ['agent_claude'],
    });

    // Leading @handles preserve exact mention order (@codex before @claude).
    const ordered = engine.postMessage({
      conversationId: 'conv_addressed',
      operationId: 'op-m-1',
      authorKind: 'human',
      authorId: 'user',
      body: '@codex @claude compare notes',
    });
    expect(ordered.reservations.map((r) => r.agentId)).toEqual(['agent_codex', 'agent_claude']);
    expect(ordered.message.body).toBe('compare notes');

    // @all wakes active unpaused participants in roster order (skips paused @gemini).
    const allRes = engine.postMessage({
      conversationId: 'conv_addressed',
      operationId: 'op-m-2',
      authorKind: 'human',
      authorId: 'user',
      body: '@all status update',
    });
    expect(allRes.reservations.map((r) => r.agentId)).toEqual(['agent_claude', 'agent_codex']);

    // External @aura mention stays separate from managed participants.
    const auraRes = engine.postMessage({
      conversationId: 'conv_addressed',
      operationId: 'op-m-3',
      authorKind: 'human',
      authorId: 'user',
      body: '@aura @codex coordinate handoff',
    });
    expect(auraRes.reservations.map((r) => r.agentId)).toEqual(['agent_codex']);
    expect(auraRes.externalMentions).toEqual(['aura']);

    // Unknown leading handle is rejected, never guessed.
    expectCollabCode(
      () =>
        engine.postMessage({
          conversationId: 'conv_addressed',
          operationId: 'op-m-unknown',
          authorKind: 'human',
          authorId: 'user',
          body: '@ghost please fix this',
        }),
      'UNKNOWN_RECIPIENT',
    );

    // None of the 4 categories of the 68 undecided Exp-4 mention expansions may alter legacy parseRecipients behavior:
    // 1) Mid-sentence mentions (46 cases)
    // 2) Leading scoped npm packages (@xterm/xterm -> UNKNOWN_RECIPIENT, NOT masked) (8 cases)
    // 3) Unicode & underscore handles (@beta_2, @team_a) (10 cases)
    // 4) Punctuation-wrapped leading mentions ((@codex):, "@codex", **@codex**, [@codex]) (4 cases)
    expectCollabCode(
      () =>
        engine.postMessage({
          conversationId: 'conv_addressed',
          operationId: 'op-scoped-pkg',
          authorKind: 'human',
          authorId: 'user',
          body: '@xterm/xterm upgrade needed',
        }),
      'UNKNOWN_RECIPIENT',
    );

    const nonTriggerBodies = [
      'Please ask @codex later',
      'Check this @codex',
      '`@codex` run tests',
      '> @codex quoted mention',
      '**@codex** bold mention',
      '(@codex): paren mention',
      '"@codex" quoted mention',
      '[@codex] bracket mention',
      '@codex_2 underscore handle should not match',
      'Contact user@codex.example.com for details',
      'Codex, please look at this',
      '#codex tag mention',
      '@* wildcard should not wake codex',
    ];
    for (let i = 0; i < nonTriggerBodies.length; i += 1) {
      const body = nonTriggerBodies[i]!;
      const directParsed = parseRecipients(
        body,
        [
          { id: 'agent_claude', handle: 'claude' },
          { id: 'agent_codex', handle: 'codex' },
          { id: 'agent_paused', handle: 'gemini', paused: true },
        ],
        ['agent_claude'],
        ['aura'],
      );
      expect(directParsed.addressed).toBe(false);
      expect(directParsed.recipients).toEqual(['agent_claude']);

      const posted = engine.postMessage({
        conversationId: 'conv_addressed',
        operationId: `op-non-exp-${i}`,
        authorKind: 'human',
        authorId: 'user',
        body,
      });
      expect(posted.reservations.map((r) => r.agentId)).toEqual(['agent_claude']);
    }

    // Literal mode (composer tick-boxes) never parses leading @codex in text.
    const literalPost = engine.postMessage({
      conversationId: 'conv_addressed',
      operationId: 'op-literal',
      authorKind: 'human',
      authorId: 'user',
      body: '@codex keep verbatim',
      recipients: ['agent_claude'],
      literal: true,
    });
    expect(literalPost.message.body).toBe('@codex keep verbatim');
    expect(literalPost.reservations.map((r) => r.agentId)).toEqual(['agent_claude']);

    // Agent reply containing leading @codex NEVER wakes @codex on an addressed floor.
    const agentClaim = engine.claimNextTurn({ leaseOwner: 'w1', leaseMs: 30_000, conversationId: 'conv_addressed', agentId: 'agent_claude' });
    const agentReply = engine.settleTurn({
      reservationId: agentClaim!.reservation.id,
      outcome: 'finished',
      replyText: '@codex please run the build right now',
      leaseOwner: 'w1',
    });
    expect(agentReply.followUpReservations).toHaveLength(0);

    // NO_REPLY_RE parity check.
    expect(NO_REPLY_RE.test(NO_REPLY)).toBe(true);
    expect(NO_REPLY_RE.test('no reply')).toBe(true);
    expect(NO_REPLY_RE.test('( NO REPLY ).')).toBe(true);
    expect(NO_REPLY_RE.test('no reply needed, here is more text')).toBe(false);
  });

  it('handles Open Floor (no reply) passing without posting messages or waking peers, and supersedes stale pending peer turns', () => {
    const { db, engine } = setupEnv();
    seedAgent(db, { id: 'agent_a', handle: 'alpha', provider: 'claude' });
    seedAgent(db, { id: 'agent_b', handle: 'beta', provider: 'codex' });
    seedAgent(db, { id: 'agent_c', handle: 'gamma', provider: 'local' });

    engine.createConversation({
      id: 'conv_open',
      title: 'Open Floor Room',
      participantAgentIds: ['agent_a', 'agent_b', 'agent_c'],
      floor: 'open',
      ordering: 'concurrent',
    });

    // Unaddressed message on Open Floor goes to everyone with choice: true.
    const post = engine.postMessage({
      conversationId: 'conv_open',
      operationId: 'op-open-1',
      authorKind: 'human',
      authorId: 'user',
      body: 'Who wants to investigate the regression?',
    });
    expect(post.reservations.map((r) => r.agentId)).toEqual(['agent_a', 'agent_b', 'agent_c']);

    // Beta passes with "(no reply)" -> settles cleanly, NO message posted, last_seq stays 1, ZERO peer wakes!
    const claimB = engine.claimNextTurn({ leaseOwner: 'wb', leaseMs: 30_000, conversationId: 'conv_open', agentId: 'agent_b' })!;
    const settleB = engine.settleTurn({
      reservationId: claimB.reservation.id,
      outcome: 'finished',
      replyText: '  (no reply)  ',
      leaseOwner: 'wb',
    });
    expect(settleB.passed).toBe(true);
    expect(settleB.replyMessage).toBeUndefined();
    expect(settleB.followUpReservations).toHaveLength(0);
    expect(engine.getConversation('conv_open')!.conversation.lastSeq).toBe(1);
    expect(engine.listMessages('conv_open')).toHaveLength(1);

    // Alpha answers substantively -> posts seq 2 and fans out peer turns to Beta and Gamma.
    const claimA = engine.claimNextTurn({ leaseOwner: 'wa', leaseMs: 30_000, conversationId: 'conv_open', agentId: 'agent_a' })!;
    const settleA = engine.settleTurn({
      reservationId: claimA.reservation.id,
      outcome: 'finished',
      replyText: 'I found the root cause in parser.ts.',
      leaseOwner: 'wa',
    });
    expect(settleA.passed).toBe(false);
    expect(settleA.replyMessage?.seq).toBe(2);
    expect(settleA.followUpReservations.map((r) => r.agentId)).toEqual(['agent_b', 'agent_c']);
    expect(settleA.followUpReservations.every((r) => r.hopDepth === 1 && r.seenChain.join(',') === 'agent_a')).toBe(true);

    // Gamma answers its initial seq-1 turn while Beta still has an un-dispatched peer turn queued ->
    // Beta's older peer reservation is atomically superseded and its outbox item cancelled!
    const claimC = engine.claimNextTurn({ leaseOwner: 'wc', leaseMs: 30_000, conversationId: 'conv_open', agentId: 'agent_c' })!;
    const settleC = engine.settleTurn({
      reservationId: claimC.reservation.id,
      outcome: 'finished',
      replyText: 'Adding a regression test now.',
      leaseOwner: 'wc',
    });
    expect(settleC.replyMessage?.seq).toBe(3);
    const supersededDiag = settleC.diagnostics.find((d) => d.kind === 'reservation_superseded' && d.agentId === 'agent_b');
    expect(supersededDiag).toBeDefined();
    const oldBetaRes = settleA.followUpReservations.find((r) => r.agentId === 'agent_b')!;
    expect(engine.getReservation(oldBetaRes.id)!.state).toBe('superseded');
    expect(engine.outbox.getByOperationId(oldBetaRes.operationId)!.state).toBe('cancelled');

    // Attempting to settle the superseded reservation is rejected atomically.
    expectCollabCode(
      () =>
        engine.settleTurn({
          reservationId: oldBetaRes.id,
          outcome: 'finished',
          replyText: 'Late reply on superseded turn',
        }),
      'RESERVATION_NOT_ACTIVE',
    );
    expect(engine.getConversation('conv_open')!.conversation.lastSeq).toBe(3);

    // Non-complete "(no reply)" does NOT silently pass (preserves RoomService.settle buffer.complete guard).
    const postIncomplete = engine.postMessage({
      conversationId: 'conv_open',
      operationId: 'op-open-incomplete',
      authorKind: 'human',
      authorId: 'user',
      body: '@alpha partial test',
      choice: true,
    });
    const incompleteSettle = engine.settleTurn({
      reservationId: postIncomplete.reservations[0]!.id,
      outcome: 'finished',
      complete: false,
      replyText: '(no reply)',
    });
    expect(incompleteSettle.passed).toBe(false);
    expect(incompleteSettle.replyMessage?.body).toBe('(no reply)');

    // Pre-commit crash during settleTurn rolls back reply, last_seq, reservation state, and follow-ups atomically.
    const postRollback = engine.postMessage({
      conversationId: 'conv_open',
      operationId: 'op-open-settle-rb',
      authorKind: 'human',
      authorId: 'user',
      body: '@beta rollback test',
    });
    const seqBeforeRb = engine.getConversation('conv_open')!.conversation.lastSeq;
    const resCountBeforeRb = engine.listReservations('conv_open').length;
    expect(() =>
      engine.settleTurn({
        reservationId: postRollback.reservations[0]!.id,
        outcome: 'finished',
        replyText: 'Should roll back completely',
        onBeforeCommit: () => {
          throw new Error('simulated crash mid-settle');
        },
      }),
    ).toThrow('simulated crash mid-settle');
    expect(engine.getConversation('conv_open')!.conversation.lastSeq).toBe(seqBeforeRb);
    expect(engine.listReservations('conv_open')).toHaveLength(resCountBeforeRb);
    expect(engine.getReservation(postRollback.reservations[0]!.id)!.state).toBe('reserved');

    // Turning Open Floor OFF cancels remaining pending peer reservations and their outbox items.
    engine.updateConversation('conv_open', { floor: 'addressed' });
    const activePeerRes = engine.listReservations('conv_open', { state: 'reserved' }).filter((r) => r.hopDepth > 0);
    expect(activePeerRes).toHaveLength(0);
  });

  it('enforces atomic stopped_through_seq stop boundaries and blocks late replies and late events without resurrecting turns', () => {
    const { db, engine } = setupEnv();
    seedAgent(db, { id: 'agent_claude', handle: 'claude', provider: 'claude' });
    seedAgent(db, { id: 'agent_codex', handle: 'codex', provider: 'codex' });

    engine.createConversation({
      id: 'conv_stop',
      title: 'Stoppable Room',
      participantAgentIds: ['agent_claude', 'agent_codex'],
      floor: 'open',
      ordering: 'concurrent',
    });

    const post1 = engine.postMessage({
      conversationId: 'conv_stop',
      operationId: 'op-stop-1',
      authorKind: 'human',
      authorId: 'user',
      body: '@claude @codex start long analysis',
    });
    const claudeRes = post1.reservations.find((r) => r.agentId === 'agent_claude')!;
    const codexRes = post1.reservations.find((r) => r.agentId === 'agent_codex')!;

    // Claude is dispatched (in flight), Codex is still reserved (queued).
    const claimedClaude = engine.claimNextTurn({ leaseOwner: 'w-claude', leaseMs: 30_000, conversationId: 'conv_stop', agentId: 'agent_claude' })!;
    expect(claimedClaude.reservation.state).toBe('dispatched');

    // User hits Stop -> atomically advances stopped_through_seq = 1, bumps revision 0 -> 1, cancels BOTH reservations & pending outbox.
    const stopResult = engine.stopConversation('conv_stop', { reason: 'User pressed stop' });
    expect(stopResult.stoppedThroughSeq).toBe(1);
    expect(stopResult.revision).toBe(1);
    expect(stopResult.cancelledReservationIds).toEqual(expect.arrayContaining([claudeRes.id, codexRes.id]));
    expect(stopResult.cancelledOutboxOperationIds).toContain(codexRes.operationId);

    const convAfterStop = engine.getConversation('conv_stop')!.conversation;
    expect(convAfterStop.stoppedThroughSeq).toBe(1);
    expect(convAfterStop.revision).toBe(1);
    expect(engine.getReservation(claudeRes.id)!.state).toBe('cancelled');
    expect(engine.getReservation(codexRes.id)!.state).toBe('cancelled');
    expect(engine.outbox.getByOperationId(codexRes.operationId)!.state).toBe('cancelled');

    // Late reply for in-flight Claude turn MUST be rejected atomically and never resurrect the turn.
    expectCollabCode(
      () =>
        engine.settleTurn({
          reservationId: claudeRes.id,
          outcome: 'finished',
          replyText: 'Late reply after stop!',
          leaseOwner: 'w-claude',
        }),
      'RESERVATION_NOT_ACTIVE',
    );
    expect(engine.listMessages('conv_stop')).toHaveLength(1);
    expect(engine.getReservation(claudeRes.id)!.state).toBe('cancelled');

    // Even if a reservation row were still marked 'dispatched', stopped_through_seq and revision guards still reject it.
    db.rawDb.prepare("UPDATE turn_reservations SET state = 'dispatched' WHERE id = ?").run(claudeRes.id);
    expectCollabCode(
      () =>
        engine.settleTurn({
          reservationId: claudeRes.id,
          outcome: 'finished',
          replyText: 'Late reply bypassing cancelled state',
        }),
      'STOPPED',
    );
    // And even if stopped_through_seq were lower, stale conversation_revision still rejects it.
    db.rawDb.prepare('UPDATE conversations SET stopped_through_seq = 0 WHERE id = ?').run('conv_stop');
    expectCollabCode(
      () =>
        engine.settleTurn({
          reservationId: claudeRes.id,
          outcome: 'finished',
          replyText: 'Late reply with stale revision',
        }),
      'STALE_REVISION',
    );
    // Restore stopped_through_seq = 1 & cancelled state.
    db.rawDb.prepare('UPDATE conversations SET stopped_through_seq = 1 WHERE id = ?').run('conv_stop');
    db.rawDb.prepare("UPDATE turn_reservations SET state = 'cancelled' WHERE id = ?").run(claudeRes.id);

    // Late agent postMessage referencing trigger_seq <= stopped_through_seq or stale expectedRevision is rejected.
    expectCollabCode(
      () =>
        engine.postMessage({
          conversationId: 'conv_stop',
          operationId: 'op-late-agent-reply',
          authorKind: 'agent',
          authorId: 'agent_claude',
          replyToSeq: 1,
          body: 'Late agent reply',
        }),
      'STOPPED',
    );
    expectCollabCode(
      () =>
        engine.postMessage({
          conversationId: 'conv_stop',
          operationId: 'op-stale-rev',
          authorKind: 'human',
          authorId: 'user',
          expectedRevision: 0,
          body: '@claude stale revision send',
        }),
      'STALE_REVISION',
    );

    // Fresh human message after Stop succeeds at seq 2 with revision 1.
    const post2 = engine.postMessage({
      conversationId: 'conv_stop',
      operationId: 'op-after-stop',
      authorKind: 'human',
      authorId: 'user',
      body: '@claude fresh direction',
    });
    expect(post2.message.seq).toBe(2);
    expect(post2.reservations[0]!.conversationRevision).toBe(1);
    const freshClaim = engine.claimNextTurn({ leaseOwner: 'w-fresh', leaseMs: 30_000, conversationId: 'conv_stop', agentId: 'agent_claude' })!;
    const freshSettle = engine.settleTurn({
      reservationId: freshClaim.reservation.id,
      outcome: 'finished',
      replyText: 'On it!',
      leaseOwner: 'w-fresh',
    });
    expect(freshSettle.replyMessage?.seq).toBe(3);
  });

  it('bounds fan-out per turn and halts runaway agent-to-agent cycles and hop chains with explicit diagnostics', () => {
    const { db, engine } = setupEnv();
    for (const n of ['a1', 'a2', 'a3', 'a4', 'a5']) {
      seedAgent(db, { id: `agent_${n}`, handle: n, provider: 'claude' });
    }

    // 1. Bounded fan-out (maxFanoutPerTurn = 2 out of 5 participants).
    engine.createConversation({
      id: 'conv_fanout',
      title: 'Bounded Fan-out Room',
      participantAgentIds: ['agent_a1', 'agent_a2', 'agent_a3', 'agent_a4', 'agent_a5'],
      floor: 'open',
      maxFanoutPerTurn: 2,
      maxAgentHops: 2,
    });
    const fanoutPost = engine.postMessage({
      conversationId: 'conv_fanout',
      operationId: 'op-fanout-1',
      authorKind: 'human',
      authorId: 'user',
      body: 'Broadcast to everyone',
    });
    expect(fanoutPost.reservations.map((r) => r.agentId)).toEqual(['agent_a1', 'agent_a2']);
    expect(fanoutPost.diagnostics).toEqual([
      {
        kind: 'fanout_bounded',
        limit: 2,
        requestedCount: 5,
        reservedCount: 2,
        droppedAgentIds: ['agent_a3', 'agent_a4', 'agent_a5'],
      },
    ]);

    // 2. Cycle protection via seen_chain_json: a1 -> a2 -> (a1 blocked as cycle).
    engine.createConversation({
      id: 'conv_cycle',
      title: 'Cycle Room',
      participantAgentIds: ['agent_a1', 'agent_a2'],
      floor: 'open',
      maxAgentHops: 6,
    });
    const cycleStart = engine.postMessage({
      conversationId: 'conv_cycle',
      operationId: 'op-cycle-1',
      authorKind: 'human',
      authorId: 'user',
      body: '@a1 kick off discussion',
    });
    const hop0 = cycleStart.reservations[0]!;
    const hop0Settle = engine.settleTurn({
      reservationId: hop0.id,
      outcome: 'finished',
      replyText: 'A1 thoughts for A2.',
    });
    expect(hop0Settle.followUpReservations).toHaveLength(1);
    const hop1 = hop0Settle.followUpReservations[0]!;
    expect(hop1.agentId).toBe('agent_a2');
    expect(hop1.hopDepth).toBe(1);
    expect(hop1.seenChain).toEqual(['agent_a1']);

    const hop1Settle = engine.settleTurn({
      reservationId: hop1.id,
      outcome: 'finished',
      replyText: 'A2 response back.',
    });
    expect(hop1Settle.followUpReservations).toHaveLength(0);
    expect(hop1Settle.diagnostics).toEqual([
      {
        kind: 'cycle_detected',
        agentId: 'agent_a1',
        hopDepth: 2,
        seenChain: ['agent_a1', 'agent_a2'],
      },
    ]);

    // 3. Hop-depth protection (maxAgentHops = 2 across 5-agent chain: hop 0 -> hop 1 -> hop 2 -> hop 3 blocked).
    engine.createConversation({
      id: 'conv_hops',
      title: 'Hop Depth Room',
      participantAgentIds: ['agent_a1', 'agent_a2', 'agent_a3', 'agent_a4', 'agent_a5'],
      floor: 'open',
      maxFanoutPerTurn: 1,
      maxAgentHops: 2,
    });
    const h0Post = engine.postMessage({
      conversationId: 'conv_hops',
      operationId: 'op-hop-0',
      authorKind: 'human',
      authorId: 'user',
      body: '@a1 start chain',
    });
    const h0 = engine.settleTurn({ reservationId: h0Post.reservations[0]!.id, outcome: 'finished', replyText: 'hop 0' });
    expect(h0.followUpReservations[0]!.agentId).toBe('agent_a2');
    expect(h0.followUpReservations[0]!.hopDepth).toBe(1);

    const h1 = engine.settleTurn({ reservationId: h0.followUpReservations[0]!.id, outcome: 'finished', replyText: 'hop 1' });
    expect(h1.followUpReservations[0]!.agentId).toBe('agent_a3');
    expect(h1.followUpReservations[0]!.hopDepth).toBe(2);

    const h2 = engine.settleTurn({ reservationId: h1.followUpReservations[0]!.id, outcome: 'finished', replyText: 'hop 2' });
    expect(h2.followUpReservations).toHaveLength(0);
    expect(h2.diagnostics).toEqual([
      {
        kind: 'hop_limit_exceeded',
        hopDepth: 3,
        maxAgentHops: 2,
        blockedAgentIds: ['agent_a1', 'agent_a2', 'agent_a4', 'agent_a5'],
      },
    ]);

    // 4. Open floor per-request openTurns window limit produces explicit open_turns_limit_reached diagnostic.
    engine.createConversation({
      id: 'conv_open_turns',
      title: 'Open Turns Cap Room',
      participantAgentIds: ['agent_a1', 'agent_a2', 'agent_a3'],
      floor: 'open',
      openTurns: 1,
      maxAgentHops: 6,
      maxFanoutPerTurn: 12,
    });
    const otPost = engine.postMessage({
      conversationId: 'conv_open_turns',
      operationId: 'op-ot-1',
      authorKind: 'human',
      authorId: 'user',
      body: '@a1 begin',
    });
    const otSettle = engine.settleTurn({
      reservationId: otPost.reservations[0]!.id,
      outcome: 'finished',
      replyText: 'A1 done',
    });
    expect(otSettle.followUpReservations).toHaveLength(1);
    expect(otSettle.diagnostics).toContainEqual({
      kind: 'open_turns_limit_reached',
      limit: 1,
      turnsSinceRequest: 1,
      blockedAgentIds: ['agent_a3'],
    });
  });

  it('recovers from crashes mid-delivery via idempotent operation_id and TransactionalOutbox with zero duplicate messages or turns', async () => {
    let clock = 1_764_700_000_000;
    const { db } = setupEnv();
    const engine = new GroupCollaborationEngine(db, { now: () => clock });
    seedAgent(db, { id: 'agent_claude', handle: 'claude', provider: 'claude' });
    seedAgent(db, { id: 'agent_codex', handle: 'codex', provider: 'codex' });

    engine.createConversation({
      id: 'conv_crash',
      title: 'Crash Recovery Room',
      participantAgentIds: ['agent_claude', 'agent_codex'],
      floor: 'addressed',
      ordering: 'concurrent',
    });

    // 1. Duplicate postMessage with identical operationId is an idempotent replay; mismatched body throws CONFLICT.
    const firstPost = engine.postMessage({
      conversationId: 'conv_crash',
      operationId: 'op-idemp-post',
      authorKind: 'human',
      authorId: 'user',
      body: '@claude run check',
    });
    const replayPost = engine.postMessage({
      conversationId: 'conv_crash',
      operationId: 'op-idemp-post',
      authorKind: 'human',
      authorId: 'user',
      body: '@claude run check',
    });
    expect(replayPost.idempotentReplay).toBe(true);
    expect(replayPost.message.id).toBe(firstPost.message.id);
    expect(replayPost.reservations).toHaveLength(1);
    expect(engine.listMessages('conv_crash')).toHaveLength(1);

    expectCollabCode(
      () =>
        engine.postMessage({
          conversationId: 'conv_crash',
          operationId: 'op-idemp-post',
          authorKind: 'human',
          authorId: 'user',
          body: '@claude different text',
        }),
      'CONFLICT',
    );

    // 2. Crash mid-delivery BEFORE host received it -> reconcile reverts to 'reserved' -> retried once with same opId.
    const claimed = engine.claimNextTurn({ leaseOwner: 'crashed-worker-1', leaseMs: 30_000, conversationId: 'conv_crash', agentId: 'agent_claude' })!;
    expect(claimed.reservation.state).toBe('dispatched');
    expect(claimed.outboxItem.state).toBe('submitting');

    clock += 60_000;
    const recNotReceived = await engine.reconcileDeliveriesOnStartup(async () => ({ status: 'not_received' }), {
      nowMs: clock,
    });
    expect(recNotReceived.revertedToReserved).toBe(1);
    expect(engine.getReservation(claimed.reservation.id)!.state).toBe('reserved');

    // Re-claim and crash AGAIN after host ALREADY completed -> reconcile commits reply ONCE atomically!
    const reclaimed = engine.claimNextTurn({ leaseOwner: 'worker-2', leaseMs: 30_000, conversationId: 'conv_crash', agentId: 'agent_claude' })!;
    expect(reclaimed.reservation.operationId).toBe(claimed.reservation.operationId);

    clock += 60_000;
    const recCompleted = await engine.reconcileDeliveriesOnStartup(
      async () => ({ status: 'completed', resultPayload: { replyText: 'Checks passed.', outcome: 'finished' } }),
      { nowMs: clock },
    );
    expect(recCompleted.adoptedCompleted).toBe(1);
    expect(engine.getReservation(claimed.reservation.id)!.state).toBe('settled');
    expect(engine.listMessages('conv_crash')).toHaveLength(2);
    expect(engine.listMessages('conv_crash')[1]!.message.body).toBe('Checks passed.');

    // Running reconciliation or settleTurn again produces ZERO duplicate messages or reservations.
    clock += 60_000;
    const recAgain = await engine.reconcileDeliveriesOnStartup(
      async () => ({ status: 'completed', resultPayload: { replyText: 'Checks passed.', outcome: 'finished' } }),
      { nowMs: clock },
    );
    expect(recAgain.reconciled).toHaveLength(0);
    const settleReplay = engine.settleTurn({
      reservationId: claimed.reservation.id,
      outcome: 'finished',
      replyText: 'Checks passed.',
    });
    expect(settleReplay.idempotentReplay).toBe(true);
    expect(engine.listMessages('conv_crash')).toHaveLength(2);

    // 3. Crash while conversation was stopped before recovery -> host 'completed' MUST NOT post late reply!
    const post2 = engine.postMessage({
      conversationId: 'conv_crash',
      operationId: 'op-stopped-crash',
      authorKind: 'human',
      authorId: 'user',
      body: '@codex deploy check',
    });
    const codexClaim = engine.claimNextTurn({ leaseOwner: 'w-codex', leaseMs: 30_000, conversationId: 'conv_crash', agentId: 'agent_codex' })!;
    engine.stopConversation('conv_crash', { reason: 'Stopped before crash' });

    clock += 60_000;
    await engine.reconcileDeliveriesOnStartup(
      async () => ({ status: 'completed', resultPayload: { replyText: 'Late crash reply that must not land', outcome: 'finished' } }),
      { nowMs: clock },
    );
    expect(engine.listMessages('conv_crash')).toHaveLength(3); // seq 1, seq 2 (Checks passed), seq 3 (@codex deploy check) — NO seq 4!
    expect(engine.getReservation(codexClaim.reservation.id)!.state).toBe('cancelled');
    expect(post2.message.seq).toBe(3);

    // 4. Crash with unreachable host -> conservative reconciliation escalates to 'uncertain', zero duplicate retries.
    const post3 = engine.postMessage({
      conversationId: 'conv_crash',
      operationId: 'op-uncertain',
      authorKind: 'human',
      authorId: 'user',
      body: '@codex uncertain test',
    });
    engine.claimNextTurn({ leaseOwner: 'w-uncertain', leaseMs: 30_000, conversationId: 'conv_crash', agentId: 'agent_codex' });
    clock += 60_000;
    const recUncertain = await engine.reconcileDeliveriesOnStartup(async () => ({ status: 'unreachable', error: 'host offline' }), {
      nowMs: clock,
    });
    expect(recUncertain.remainedUncertain).toBe(1);
    expect(recUncertain.manualResolutionRequired).toHaveLength(1);
    expect(engine.outbox.getByOperationId(post3.reservations[0]!.operationId)!.state).toBe('uncertain');

    // 5. Crash where host reports 'stopped' or 'failed' synchronizes turn_reservations -> 'cancelled' cleanly.
    const post4 = engine.postMessage({
      conversationId: 'conv_crash',
      operationId: 'op-host-stopped',
      authorKind: 'human',
      authorId: 'user',
      body: '@claude host stopped test',
    });
    engine.claimNextTurn({ leaseOwner: 'w-stop', leaseMs: 30_000, conversationId: 'conv_crash', agentId: 'agent_claude' });
    clock += 60_000;
    const recStopped = await engine.reconcileDeliveriesOnStartup(
      async (opId) => (opId === post4.reservations[0]!.operationId ? { status: 'stopped', error: 'killed on host' } : { status: 'unreachable' }),
      { nowMs: clock },
    );
    expect(recStopped.cancelledStopped).toBe(1);
    expect(engine.getReservation(post4.reservations[0]!.id)!.state).toBe('cancelled');
    expect(engine.outbox.getByOperationId(post4.reservations[0]!.operationId)!.state).toBe('cancelled');
  });

  it('preserves WatcherService outsideWatcher isolation and server/collab acceptShared compatibility', () => {
    const { db, engine } = setupEnv();
    seedAgent(db, { id: 'agent_builder', handle: 'builder', provider: 'claude' });
    seedAgent(db, { id: 'agent_watcher', handle: 'watcher', provider: 'codex' });

    engine.createConversation({
      id: 'conv_team',
      teamId: 'team_one',
      title: 'Team Room',
      participantAgentIds: ['agent_builder', 'agent_watcher'],
      watcherAgentIds: ['agent_watcher'],
      floor: 'open',
    });

    // Unaddressed Open Floor broadcast wakes builder only (never wakes the team's Watcher).
    const broadcast = engine.postMessage({
      conversationId: 'conv_team',
      operationId: 'op-w-1',
      authorKind: 'human',
      authorId: 'user',
      body: 'Team check-in',
    });
    expect(broadcast.reservations.map((r) => r.agentId)).toEqual(['agent_builder']);

    // Explicit @watcher wakes the Watcher, and the Watcher's reply does NOT fan out on Open Floor.
    const wakeWatcher = engine.postMessage({
      conversationId: 'conv_team',
      operationId: 'op-w-2',
      authorKind: 'human',
      authorId: 'user',
      body: '@watcher inspect CI',
    });
    expect(wakeWatcher.reservations.map((r) => r.agentId)).toEqual(['agent_watcher']);
    const watcherSettle = engine.settleTurn({
      reservationId: wakeWatcher.reservations[0]!.id,
      outcome: 'finished',
      replyText: 'CI green.',
    });
    expect(watcherSettle.followUpReservations).toHaveLength(0);

    // outsideWatcher delivery can be cancelled cleanly by activation id and preserves marker metadata.
    const outsidePost = engine.postMessage({
      conversationId: 'conv_team',
      operationId: 'op-w-outside',
      authorKind: 'human',
      authorId: 'user',
      recipients: ['agent_builder'],
      choice: true,
      sender: { id: 'watcher:agent_watcher', name: '@watcher', platform: 'Lattice Aspect' },
      outsideWatcher: { sourceId: 'src-1', sourceKind: 'webhook', activation: 'act-123' },
      body: 'Webhook event arrived',
    });
    const storedMsgs = engine.listMessages('conv_team');
    expect(storedMsgs.at(-1)?.metadata?.outsideWatcher?.activation).toBe('act-123');
    const cancelled = engine.cancelOutsideWatcher('act-123');
    expect(cancelled.cancelledReservationIds).toEqual([outsidePost.reservations[0]!.id]);
    expect(engine.getReservation(outsidePost.reservations[0]!.id)!.state).toBe('cancelled');

    // server/collab acceptSharedRun compatibility: idempotent on key, addressed shared_room, tracks status.
    const shared1 = engine.acceptSharedRun({
      key: 'shared-run-42',
      title: 'Remote Peer Task',
      agentId: 'agent_builder',
      text: 'Run the shared verification script.',
      projectId: 'proj_shared',
    });
    expect(shared1.idempotentReplay).toBe(false);
    const shared2 = engine.acceptSharedRun({
      key: 'shared-run-42',
      title: 'Remote Peer Task',
      agentId: 'agent_builder',
      text: 'Run the shared verification script.',
      projectId: 'proj_shared',
    });
    expect(shared2.idempotentReplay).toBe(true);
    expect(shared2.reservationId).toBe(shared1.reservationId);
    const convView = engine.getConversation(shared1.conversationId)!;
    expect(convView.conversation.kind).toBe('shared_room');
    expect(convView.meta.floor).toBe('addressed');
    expect(engine.getSharedRunStatus('shared-run-42')?.reservationState).toBe('reserved');

    engine.settleTurn({
      reservationId: shared1.reservationId,
      outcome: 'finished',
      replyText: 'Shared run complete.',
    });
    expect(engine.getSharedRunStatus('shared-run-42')?.reservationState).toBe('settled');
    expect(engine.getSharedRunStatus('shared-run-42')?.outboxState).toBe('completed');
  });

  it('imports legacy rooms.json idempotently with SHA-256 receipts, verifies exact semantic equivalence, and isolates RoomsShadowAdapter failures', () => {
    const { dir, db } = setupEnv();
    const roomsDir = path.join(dir, 'rooms');
    fs.mkdirSync(roomsDir, { recursive: true });
    const roomsFile = path.join(roomsDir, 'rooms.json');

    const legacyState: LegacyRoomsStateLike = {
      schemaVersion: 2,
      rooms: [
        {
          id: 'room0001',
          key: 'key-room-1',
          version: 2,
          title: 'Core Room',
          cwd: 'C:\\Users\\you\\workspace\\proj-alpha',
          projectId: 'proj-alpha',
          participants: [
            { id: 'p-claude', handle: 'claude', provider: 'claude', sessionId: 'sess-c1', cursor: 2 },
            { id: 'p-codex', handle: 'codex', provider: 'codex', sessionId: 'sess-x1', cursor: 1 },
            { id: 'p-cursor', handle: 'legacy-cur', provider: 'cursor' as unknown as Room['participants'][number]['provider'], sessionId: 'sess-cur', cursor: 0 },
          ],
          defaultRecipients: ['p-claude'],
          ordering: 'parallel',
          floor: 'open',
          openTurns: 16,
          revision: 3,
          createdAt: '2026-12-01T10:00:00.000Z',
          updatedAt: '2026-12-01T10:30:00.000Z',
        },
        {
          id: 'room0002',
          key: 'shared-run-key-7',
          version: 2,
          title: 'Shared Run Room',
          cwd: 'C:\\Users\\you\\workspace\\proj-alpha',
          participants: [{ id: 'agent', handle: 'agent', provider: 'local', sessionId: 'sess-local-7', cursor: 1 }],
          defaultRecipients: ['agent'],
          ordering: 'sequential',
          floor: 'addressed',
          revision: 1,
          createdAt: '2026-12-01T11:00:00.000Z',
          updatedAt: '2026-12-01T11:10:00.000Z',
          archivedAt: '2026-12-01T11:20:00.000Z',
        },
      ],
      messages: [
        {
          seq: 1,
          roomId: 'room0001',
          author: 'user',
          text: 'Check the schema.',
          at: '2026-12-01T10:05:00.000Z',
          recipients: ['p-claude', 'p-codex'],
          externalMentions: ['aura'],
          outsideWatcher: { sourceId: 's-1', sourceKind: 'folder', activation: 'act-9' },
          key: 'msg-key-1',
        },
        {
          seq: 2,
          roomId: 'room0001',
          author: 'p-claude',
          text: 'Schema looks clean.',
          at: '2026-12-01T10:06:00.000Z',
          replyTo: 1,
          deliveryId: 'deliv-1',
          outcome: 'finished',
        },
        {
          seq: 1,
          roomId: 'room0002',
          author: 'system',
          kind: 'assignment',
          text: 'Shared task payload',
          at: '2026-12-01T11:01:00.000Z',
          recipients: ['agent'],
          key: 'shared-run-key-7',
        },
      ] as RoomMessage[],
      deliveries: [
        {
          id: 'deliv-1',
          roomId: 'room0001',
          messageSeq: 1,
          participantId: 'p-claude',
          sessionId: 'sess-c1',
          key: 'room:room0001:deliv-1',
          state: 'finished',
          replySeq: 2,
          choice: true,
          createdAt: '2026-12-01T10:05:00.000Z',
          updatedAt: '2026-12-01T10:06:00.000Z',
        },
        {
          id: 'deliv-2',
          roomId: 'room0001',
          messageSeq: 1,
          participantId: 'p-codex',
          sessionId: 'sess-x1',
          key: 'room:room0001:deliv-2',
          state: 'finished',
          choice: true,
          passed: true,
          outsideWatcher: { sourceId: 's-1', sourceKind: 'folder', activation: 'act-9' },
          createdAt: '2026-12-01T10:05:00.000Z',
          updatedAt: '2026-12-01T10:06:30.000Z',
        },
        {
          id: 'deliv-shared-1',
          roomId: 'room0002',
          messageSeq: 1,
          participantId: 'agent',
          sessionId: 'sess-local-7',
          key: 'room:room0002:deliv-shared-1',
          state: 'queued',
          shared: true,
          createdAt: '2026-12-01T11:01:00.000Z',
          updatedAt: '2026-12-01T11:01:00.000Z',
        },
      ] as RoomDelivery[],
      nextSeq: { room0001: 3, room0002: 2 },
    };

    const rawBytes = Buffer.from(JSON.stringify(legacyState, null, 2), 'utf8');
    const fileSha = createHash('sha256').update(rawBytes).digest('hex');
    fs.writeFileSync(roomsFile, rawBytes);

    // First import completes and writes import_receipts with exact SHA-256.
    const first = importLegacyRoomsState(db, dir);
    expect(first.status).toBe('completed');
    expect(first.sourceSha256).toBe(fileSha);
    expect(first.importedRooms).toBe(2);
    expect(first.importedMessages).toBe(3);
    expect(first.importedDeliveries).toBe(3);
    expect(first.skippedCursorParticipants).toBe(1);

    // Retired 'cursor' provider is NEVER written into active agents table.
    const cursorRows = db.rawDb.prepare("SELECT COUNT(*) AS cnt FROM agents WHERE preferred_provider = 'cursor'").get() as { cnt: number };
    expect(cursorRows.cnt).toBe(0);

    // Legacy rooms.json is untouched byte-for-byte, and schema.json keeps ignoredByOlder: true.
    expect(fs.readFileSync(roomsFile).equals(rawBytes)).toBe(true);
    expect(readLatticeSchemaMarker(dir)?.ignoredByOlder).toBe(true);

    // Second import with unchanged file is idempotently skipped with identical counts.
    const second = importLegacyRoomsState(db, dir);
    expect(second.status).toBe('skipped');
    expect(second.receiptId).toBe(first.receiptId);

    // Semantic equivalence passes across rooms, participants, floor/ordering, messages, sequences, and deliveries.
    const eq = verifyRoomsSemanticEquivalence(legacyState, db);
    expect(eq.equivalent).toBe(true);
    expect(eq.checkedRooms).toBe(2);
    expect(eq.checkedMessages).toBe(3);
    expect(eq.checkedDeliveries).toBe(3);
    expect(eq.mismatches).toEqual([]);

    // Incremental rooms.json update re-imports cleanly with new SHA-256 and preserves equivalence.
    const updatedState: LegacyRoomsStateLike = {
      ...legacyState,
      messages: [
        ...legacyState.messages,
        {
          seq: 3,
          roomId: 'room0001',
          author: 'user',
          text: 'Follow-up message after update.',
          at: '2026-12-01T10:15:00.000Z',
          recipients: ['p-claude'],
          key: 'msg-key-3',
        },
      ],
      nextSeq: { room0001: 4, room0002: 2 },
    };
    const updatedBytes = Buffer.from(JSON.stringify(updatedState, null, 2), 'utf8');
    fs.writeFileSync(roomsFile, updatedBytes);
    const third = importLegacyRoomsState(db, dir);
    expect(third.status).toBe('completed');
    expect(third.sourceSha256).not.toBe(first.sourceSha256);
    expect(verifyRoomsSemanticEquivalence(updatedState, db).equivalent).toBe(true);
    // Semantic equivalence catches drift if compared against stale legacy snapshot.
    const driftReport = verifyRoomsSemanticEquivalence(legacyState, db);
    expect(driftReport.equivalent).toBe(false);
    expect(driftReport.mismatches.length).toBeGreaterThan(0);

    // RoomsShadowAdapter additive mirror + failure isolation.
    const loggedErrors: string[] = [];
    const adapter = new RoomsShadowAdapter({
      db,
      onError: (msg) => loggedErrors.push(msg),
    });
    const snapshot = buildRoomShadowSnapshot(updatedState);
    expect(adapter.mirrorState(snapshot)).toEqual({ mirrored: true });
    expect(adapter.mirrorState(snapshot)).toEqual({ mirrored: true }); // deduped fast path
    expect(adapter.status().authoritativeStore).toBe('legacy-json');
    expect(adapter.status().skippedCount).toBe(1);
    expect(readLatticeSchemaMarker(dir)?.ignoredByOlder).toBe(true);

    // Read-only LatticeDb never throws in RoomsShadowAdapter.
    const roDb = LatticeDb.open(dir, { readOnly: true });
    openDbs.push(roDb);
    const roAdapter = new RoomsShadowAdapter({ db: roDb });
    const roRes = roAdapter.mirrorState(snapshot);
    expect(roRes.mirrored).toBe(false);
    expect(roRes.error).toContain('read-only');

    // Faulty mirror (throws with secret token + throwing logger) NEVER throws and redacts secrets.
    const plantedSecret = 'sk-ant-api03-syntheticSecretToken123456';
    const faultyAdapter = new RoomsShadowAdapter({
      db,
      beforeMirror: () => {
        throw new Error(`Mirror boom with ${plantedSecret}`);
      },
      onError: () => {
        throw new Error('logger boom');
      },
    });
    const failedRes = faultyAdapter.mirrorState(snapshot);
    expect(failedRes.mirrored).toBe(false);
    expect(failedRes.error).not.toContain(plantedSecret);
    expect(faultyAdapter.status().failedCount).toBe(1);
    expect(faultyAdapter.status().lastError).not.toContain(plantedSecret);

    // Closed DB and malformed snapshot also never throw.
    const malformed = adapter.mirrorState(null as unknown as typeof snapshot);
    expect(malformed.mirrored).toBe(false);
    db.close();
    const afterClose = adapter.mirrorState({ ...snapshot, sourceSha256: 'a'.repeat(64) });
    expect(afterClose.mirrored).toBe(false);
    expect(loggedErrors.length).toBeGreaterThanOrEqual(2);
  });

  it('performs bidirectional compareRoomsWithShadow drift detection and deletes SQLite rows for deleted rooms and messages', () => {
    const { dir, db } = setupEnv();
    const baseState: LegacyRoomsStateLike = {
      schemaVersion: 2,
      rooms: [
        {
          id: 'room-keep',
          version: 2,
          title: 'Active Room',
          cwd: 'C:\\Users\\you\\workspace\\proj-a',
          participants: [
            { id: 'p-claude', handle: 'claude', provider: 'claude', sessionId: 'sess-c1', cursor: 2 },
          ],
          defaultRecipients: ['p-claude'],
          ordering: 'parallel',
          floor: 'open',
          revision: 1,
          createdAt: '2026-12-02T10:00:00.000Z',
          updatedAt: '2026-12-02T10:10:00.000Z',
        },
        {
          id: 'room-prune',
          version: 2,
          title: 'Soon Pruned Room',
          cwd: 'C:\\Users\\you\\workspace\\proj-a',
          participants: [
            { id: 'p-codex', handle: 'codex', provider: 'codex', sessionId: 'sess-x1', cursor: 1 },
          ],
          defaultRecipients: ['p-codex'],
          ordering: 'sequential',
          floor: 'addressed',
          revision: 1,
          createdAt: '2026-12-02T11:00:00.000Z',
          updatedAt: '2026-12-02T11:05:00.000Z',
        },
      ],
      messages: [
        {
          seq: 1,
          roomId: 'room-keep',
          author: 'user',
          text: 'Initial prompt',
          at: '2026-12-02T10:01:00.000Z',
          recipients: ['p-claude'],
          key: 'k-1',
        },
        {
          seq: 2,
          roomId: 'room-keep',
          author: 'p-claude',
          text: 'Initial reply',
          at: '2026-12-02T10:02:00.000Z',
          replyTo: 1,
          outcome: 'finished',
        },
        {
          seq: 1,
          roomId: 'room-prune',
          author: 'user',
          text: 'Historical message in pruned room',
          at: '2026-12-02T11:01:00.000Z',
          recipients: ['p-codex'],
          key: 'k-prune-1',
        },
      ] as RoomMessage[],
      deliveries: [],
      nextSeq: { 'room-keep': 3, 'room-prune': 2 },
    };

    // Minor 3: one-time WAL-safe SQLite snapshot runs off the save path at startup, then importLegacyRoomsState reuses its recorded backupPath.
    prepareRoomsShadowBackup(db);
    const initialImport = importLegacyRoomsState(db, baseState);
    expect(initialImport.status).toBe('completed');
    expect(initialImport.deletedRooms).toBe(0);
    expect(initialImport.deletedMessages).toBe(0);
    expect(initialImport.backupPath).toBeDefined();
    expect(fs.existsSync(initialImport.backupPath!)).toBe(true);

    // 1. Exact match (also verified against a read-only handle to prove zero mutation).
    const roDb = LatticeDb.open(dir, { readOnly: true });
    openDbs.push(roDb);
    const exact = compareRoomsWithShadow(roDb, baseState);
    expect(exact).toEqual({
      equivalent: true,
      missingInShadowRooms: [],
      extraInShadowRooms: [],
      missingInShadowMessages: [],
      extraInShadowMessages: [],
      mismatchedMessages: [],
    });

    // 2. Missing message in shadow (legacy snapshot gained seq 3 not yet mirrored).
    const withNewLegacyMsg: LegacyRoomsStateLike = {
      ...baseState,
      messages: [
        ...baseState.messages,
        {
          seq: 3,
          roomId: 'room-keep',
          author: 'user',
          text: 'Not yet mirrored',
          at: '2026-12-02T10:05:00.000Z',
          recipients: ['p-claude'],
          key: 'k-3',
        },
      ],
      nextSeq: { 'room-keep': 4, 'room-prune': 2 },
    };
    const missingMsgCmp = compareRoomsWithShadow(db, withNewLegacyMsg);
    expect(missingMsgCmp.equivalent).toBe(false);
    expect(missingMsgCmp.missingInShadowMessages).toEqual([{ roomId: 'room-keep', seq: 3 }]);
    expect(missingMsgCmp.extraInShadowMessages).toEqual([]);

    // 3. Mismatched message body and replyTo detected with exact field names.
    const mutatedSnapshot: LegacyRoomsStateLike = {
      ...baseState,
      messages: baseState.messages.map((m) =>
        m.roomId === 'room-keep' && m.seq === 2 ? { ...m, text: 'Edited body text', replyTo: 99 } : m,
      ),
    };
    const mismatchCmp = compareRoomsWithShadow(db, mutatedSnapshot);
    expect(mismatchCmp.equivalent).toBe(false);
    expect(mismatchCmp.mismatchedMessages).toEqual([
      { roomId: 'room-keep', seq: 2, field: 'body' },
      { roomId: 'room-keep', seq: 2, field: 'replyTo' },
    ]);

    // 4. Before mirroring a deletion, compareRoomsWithShadow detects extra room and extra messages in SQLite.
    const prunedState: LegacyRoomsStateLike = {
      ...baseState,
      rooms: baseState.rooms.filter((r) => r.id === 'room-keep'),
      messages: baseState.messages.filter((m) => m.roomId === 'room-keep' && m.seq !== 1),
      nextSeq: { 'room-keep': 3 },
    };
    const preSyncDrift = compareRoomsWithShadow(db, prunedState);
    expect(preSyncDrift.equivalent).toBe(false);
    expect(preSyncDrift.extraInShadowRooms).toEqual(['room-prune']);
    expect(preSyncDrift.extraInShadowMessages).toEqual([
      { roomId: 'room-keep', seq: 1 },
      { roomId: 'room-prune', seq: 1 },
    ]);

    // 5. Mirroring the deletion DELETES SQLite rows for deleted room AND deleted message -> drift clears to equivalent: true.
    const pruneImport = importLegacyRoomsState(db, prunedState);
    expect(pruneImport.status).toBe('completed');
    expect(pruneImport.deletedRooms).toBe(1);
    expect(pruneImport.deletedMessages).toBe(2);

    const prunedMeta = db.rawDb
      .prepare('SELECT conversation_id FROM room_shadow_meta WHERE legacy_room_id = ?')
      .get('room-prune') as { conversation_id: string } | undefined;
    expect(prunedMeta).toBeUndefined();

    const remainingKeepMsgs = db.rawDb
      .prepare(
        `SELECT m.seq, m.body FROM messages m
         INNER JOIN room_shadow_meta rsm ON rsm.conversation_id = m.conversation_id
         WHERE rsm.legacy_room_id = ? ORDER BY m.seq ASC`,
      )
      .all('room-keep') as Array<{ seq: number; body: string }>;
    expect(remainingKeepMsgs).toEqual([{ seq: 2, body: 'Initial reply' }]);

    const postSyncCmp = compareRoomsWithShadow(db, prunedState);
    expect(postSyncCmp).toEqual({
      equivalent: true,
      missingInShadowRooms: [],
      extraInShadowRooms: [],
      missingInShadowMessages: [],
      extraInShadowMessages: [],
      mismatchedMessages: [],
    });

    // 6. Subsequent incremental append skips unchanged rooms and does not re-delete.
    const followUpPrunedState: LegacyRoomsStateLike = {
      ...prunedState,
      messages: [
        ...prunedState.messages,
        {
          seq: 3,
          roomId: 'room-keep',
          author: 'user',
          text: 'After prune',
          at: '2026-12-02T10:12:00.000Z',
          recipients: ['p-claude'],
          key: 'k-after-prune',
        },
      ],
      nextSeq: { 'room-keep': 4 },
    };
    const thirdImport = importLegacyRoomsState(db, followUpPrunedState);
    expect(thirdImport.deletedRooms).toBe(0);
    expect(thirdImport.deletedMessages).toBe(0);
    expect(thirdImport.importedMessages).toBe(1);
    expect(compareRoomsWithShadow(db, followUpPrunedState).equivalent).toBe(true);
    expect(readLatticeSchemaMarker(dir)?.ignoredByOlder).toBe(true);
  });

  it('tracks sanitized RoomsShadowAdapter.getStats() telemetry with zero message bodies and secret-redacted lastError', () => {
    const { dir, db } = setupEnv();
    let tick = Date.parse('2026-12-04T08:00:00.000Z');
    const adapter = new RoomsShadowAdapter({
      db,
      now: () => new Date(tick),
    });

    expect(adapter.getStats()).toEqual({
      mirrorCount: 0,
      skipCount: 0,
      errorCount: 0,
      lastRoomsCount: 0,
      lastMessagesCount: 0,
    });

    const sensitiveBody = 'TOP_SECRET_MESSAGE_BODY_NEVER_IN_STATS';
    const state1: LegacyRoomsStateLike = {
      schemaVersion: 2,
      rooms: [
        {
          id: 'room-stats-1',
          version: 2,
          title: 'Stats Room',
          cwd: 'C:\\Users\\you\\workspace\\stats',
          participants: [
            { id: 'p-claude', handle: 'claude', provider: 'claude', sessionId: 'sess-s1', cursor: 1 },
          ],
          defaultRecipients: ['p-claude'],
          ordering: 'parallel',
          floor: 'open',
          revision: 1,
          createdAt: '2026-12-04T07:50:00.000Z',
          updatedAt: '2026-12-04T07:55:00.000Z',
        },
      ],
      messages: [
        {
          seq: 1,
          roomId: 'room-stats-1',
          author: 'user',
          text: sensitiveBody,
          at: '2026-12-04T07:55:00.000Z',
          recipients: ['p-claude'],
        },
      ] as RoomMessage[],
      deliveries: [],
      nextSeq: { 'room-stats-1': 2 },
    };

    const snap1 = buildRoomShadowSnapshot(state1);
    expect(adapter.mirrorState(snap1)).toEqual({ mirrored: true });
    expect(adapter.getStats()).toEqual({
      mirrorCount: 1,
      skipCount: 0,
      errorCount: 0,
      lastSourceSha256: snap1.sourceSha256,
      lastMirroredAt: '2026-12-04T08:00:00.000Z',
      lastRoomsCount: 1,
      lastMessagesCount: 1,
    });

    // Identical snapshot increments skipCount without bumping mirrorCount.
    tick += 5_000;
    expect(adapter.mirrorState(snap1)).toEqual({ mirrored: true });
    expect(adapter.getStats()).toEqual({
      mirrorCount: 1,
      skipCount: 1,
      errorCount: 0,
      lastSourceSha256: snap1.sourceSha256,
      lastMirroredAt: '2026-12-04T08:00:00.000Z',
      lastRoomsCount: 1,
      lastMessagesCount: 1,
    });

    // Error with embedded synthetic secret redacts lastError and increments errorCount.
    const syntheticToken = 'sk-ant-api03-syntheticStatsSecret987654321';
    const failingAdapter = new RoomsShadowAdapter({
      db,
      beforeMirror: () => {
        throw new Error(`Shadow write failed with Bearer ${syntheticToken}`);
      },
    });
    const failed = failingAdapter.mirrorState(snap1);
    expect(failed.mirrored).toBe(false);

    const failStats = failingAdapter.getStats();
    expect(failStats.errorCount).toBe(1);
    expect(failStats.mirrorCount).toBe(0);
    expect(failStats.skipCount).toBe(0);
    expect(failStats.lastError).toBeDefined();
    expect(failStats.lastError).not.toContain(syntheticToken);
    expect(JSON.stringify(adapter.getStats())).not.toContain(sensitiveBody);
    expect(JSON.stringify(failStats)).not.toContain(sensitiveBody);
    expect(JSON.stringify(failStats)).not.toContain(syntheticToken);
    expect(readLatticeSchemaMarker(dir)?.ignoredByOlder).toBe(true);
  });

  it('audits AST mention masking across code/quote/URL/Unicode/malformed fuzz corpus while preserving live parseRecipients parity', () => {
    const { dir, db, engine } = setupEnv();
    seedAgent(db, { id: 'agent_orion', handle: 'orion', provider: 'claude' });
    seedAgent(db, { id: 'agent_kepler', handle: 'kepler', provider: 'codex' });

    const handles = ['orion', 'kepler'] as const;

    const fuzzCases: ReadonlyArray<{
      readonly name: string;
      readonly input: string;
      readonly expectedRaw: readonly string[];
      readonly expectedMasked: readonly string[];
      readonly expectedSuppressed: readonly string[];
    }> = [
      {
        name: 'single-line triple-backtick code span',
        input: '```@Orion```',
        expectedRaw: ['orion'],
        expectedMasked: [],
        expectedSuppressed: ['orion'],
      },
      {
        name: 'fenced code block',
        input: 'Check this block:\n```ts\nconst who = "@Orion";\n```\nDone.',
        expectedRaw: ['orion'],
        expectedMasked: [],
        expectedSuppressed: ['orion'],
      },
      {
        name: 'indented code block',
        input: 'Example:\n\n    @Orion run build\n',
        expectedRaw: ['orion'],
        expectedMasked: [],
        expectedSuppressed: ['orion'],
      },
      {
        name: 'inline code',
        input: 'Run `@Orion` in the terminal.',
        expectedRaw: ['orion'],
        expectedMasked: [],
        expectedSuppressed: ['orion'],
      },
      {
        name: 'blockquote',
        input: '> @Orion said earlier\n> > @Kepler replied',
        expectedRaw: ['orion', 'kepler'],
        expectedMasked: [],
        expectedSuppressed: ['orion', 'kepler'],
      },
      {
        name: 'link URL masked while label mention preserved',
        input: '[ask @Orion](https://example.com/@Kepler)',
        expectedRaw: ['orion', 'kepler'],
        expectedMasked: ['orion'],
        expectedSuppressed: ['kepler'],
      },
      {
        name: 'image URL masked',
        input: '![diagram](https://cdn.example.com/?owner=@Orion)',
        expectedRaw: ['orion'],
        expectedMasked: [],
        expectedSuppressed: ['orion'],
      },
      {
        name: 'reference definition URL masked',
        input: '[ref]: https://example.com/@Orion',
        expectedRaw: ['orion'],
        expectedMasked: [],
        expectedSuppressed: ['orion'],
      },
      {
        name: 'scoped path and scoped npm package never spuriously wake',
        input: 'Import @/scoped/path and @orion/pkg safely.',
        expectedRaw: [],
        expectedMasked: [],
        expectedSuppressed: [],
      },
      {
        name: 'email addresses never spuriously wake',
        input: 'Email foo@example.com or alerts@orion.example.com for help.',
        expectedRaw: [],
        expectedMasked: [],
        expectedSuppressed: [],
      },
      {
        name: 'Unicode prefix + emoji surrogate pair preserves exact UTF-16 mask offsets',
        input: '你好 🚀\n```\n@Orion\n```\n请看 @Kepler 并忽略 @orioné',
        expectedRaw: ['orion', 'kepler'],
        expectedMasked: ['kepler'],
        expectedSuppressed: ['orion'],
      },
      {
        name: 'malformed unclosed fenced code block still masks interior mentions',
        input: '```js\n@Orion inside unclosed fence\n@Kepler also inside',
        expectedRaw: ['orion', 'kepler'],
        expectedMasked: [],
        expectedSuppressed: ['orion', 'kepler'],
      },
      {
        name: 'malformed unclosed inline backtick and broken link never throw',
        input: '`@Orion unclosed tick and [broken(@Kepler',
        expectedRaw: ['orion', 'kepler'],
        expectedMasked: ['orion', 'kepler'],
        expectedSuppressed: [],
      },
    ];

    for (const tc of fuzzCases) {
      const masked = stripCodeAndQuotesForMentions(tc.input);
      // Line layout and UTF-16 length remain strictly preserved.
      expect(masked.length, tc.name).toBe(tc.input.length);
      expect(masked.split('\n').length, tc.name).toBe(tc.input.split('\n').length);

      const audit = auditMentionMasking(tc.input, handles);
      expect(audit.rawHandles, tc.name).toEqual(tc.expectedRaw);
      expect(audit.maskedHandles, tc.name).toEqual(tc.expectedMasked);
      expect(audit.suppressedInCodeOrQuotes, tc.name).toEqual(tc.expectedSuppressed);
    }

    // Verify live GroupCollaborationEngine still uses verbatim shared/rooms.ts parseRecipients (zero AST/Exp-4 changes).
    engine.createConversation({
      id: 'conv_ast_parity',
      title: 'Live Parity Check',
      participantAgentIds: ['agent_orion', 'agent_kepler'],
      floor: 'addressed',
      defaultRecipients: ['agent_orion'],
    });

    // Mid-sentence @kepler still does NOT wake @kepler; falls back to defaultRecipients (agent_orion).
    const midSentence = engine.postMessage({
      conversationId: 'conv_ast_parity',
      operationId: 'op-ast-mid',
      authorKind: 'human',
      authorId: 'user',
      body: 'Please ask @kepler later',
    });
    expect(midSentence.reservations.map((r) => r.agentId)).toEqual(['agent_orion']);

    // Leading scoped npm package still hits UNKNOWN_RECIPIENT verbatim per parseRecipients.
    expectCollabCode(
      () =>
        engine.postMessage({
          conversationId: 'conv_ast_parity',
          operationId: 'op-ast-scoped',
          authorKind: 'human',
          authorId: 'user',
          body: '@xterm/xterm bump version',
        }),
      'UNKNOWN_RECIPIENT',
    );

    // Leading blockquote / inline code still falls back to defaultRecipients verbatim per parseRecipients.
    const quotedPost = engine.postMessage({
      conversationId: 'conv_ast_parity',
      operationId: 'op-ast-quote',
      authorKind: 'human',
      authorId: 'user',
      body: '> @kepler quoted line',
    });
    expect(quotedPost.reservations.map((r) => r.agentId)).toEqual(['agent_orion']);
    expect(readLatticeSchemaMarker(dir)?.ignoredByOlder).toBe(true);
  });

  it('cancels reserved and dispatched reservations atomically with outbox cleanup and throws NOT_FOUND / CONFLICT on invalid states', () => {
    const { db, engine } = setupEnv();
    seedAgent(db, { id: 'agent_claude', handle: 'claude', provider: 'claude' });
    seedAgent(db, { id: 'agent_codex', handle: 'codex', provider: 'codex' });

    engine.createConversation({
      id: 'conv_cancel_res',
      title: 'Cancel Reservation Test',
      participantAgentIds: ['agent_claude', 'agent_codex'],
      floor: 'open',
      ordering: 'concurrent',
    });

    // Missing reservation -> coded NOT_FOUND
    expectCollabCode(() => engine.cancelReservation('res_does_not_exist'), 'NOT_FOUND');

    // Post message creating two reserved reservations
    const posted = engine.postMessage({
      conversationId: 'conv_cancel_res',
      operationId: 'op-cancel-test-1',
      authorKind: 'human',
      authorId: 'user',
      body: '@claude @codex review cancelReservation',
      nowMs: 1_700_000_000_000,
    });
    const claudeRes = posted.reservations.find((r) => r.agentId === 'agent_claude')!;
    const codexRes = posted.reservations.find((r) => r.agentId === 'agent_codex')!;

    // 1. Cancel a 'reserved' reservation (with synthetic secret in reason -> redacted in outbox error)
    const secret = 'sk-ant-api03-cancelReservationSecret987654321';
    const cancelledReserved = engine.cancelReservation(claudeRes.id, {
      reason: `User cancelled Bearer ${secret}`,
      nowMs: 1_700_000_001_000,
    });
    expect(cancelledReserved.previousState).toBe('reserved');
    expect(cancelledReserved.reservation.state).toBe('cancelled');
    expect(cancelledReserved.outboxItem?.state).toBe('cancelled');
    expect(cancelledReserved.outboxItem?.leaseOwner).toBeUndefined();
    expect(cancelledReserved.outboxItem?.error).not.toContain(secret);
    expect(engine.getReservation(claudeRes.id)?.state).toBe('cancelled');

    // Re-cancelling an already-cancelled reservation throws coded CONFLICT
    expectCollabCode(() => engine.cancelReservation(claudeRes.id), 'CONFLICT');

    // Late settleTurn on cancelled reservation is rejected with RESERVATION_NOT_ACTIVE
    expectCollabCode(
      () =>
        engine.settleTurn({
          reservationId: claudeRes.id,
          outcome: 'finished',
          replyText: 'late reply after cancel',
          nowMs: 1_700_000_002_000,
        }),
      'RESERVATION_NOT_ACTIVE',
    );

    // 2. Claim codex's reservation (-> 'dispatched' + outbox 'submitting'), then cancel it
    const claimed = engine.claimNextTurn({
      leaseOwner: 'worker-cancel',
      leaseMs: 30_000,
      conversationId: 'conv_cancel_res',
      agentId: 'agent_codex',
      nowMs: 1_700_000_003_000,
    });
    expect(claimed?.reservation.id).toBe(codexRes.id);
    expect(claimed?.reservation.state).toBe('dispatched');

    const cancelledDispatched = engine.cancelReservation(codexRes.id, {
      reason: 'Interrupted active turn',
      nowMs: 1_700_000_004_000,
    });
    expect(cancelledDispatched.previousState).toBe('dispatched');
    expect(cancelledDispatched.reservation.state).toBe('cancelled');
    expect(cancelledDispatched.outboxItem?.state).toBe('cancelled');
    expect(cancelledDispatched.outboxItem?.leaseOwner).toBeUndefined();
    expect(cancelledDispatched.outboxItem?.leaseUntil).toBeUndefined();

    // Neither cancelled reservation can ever be claimed
    expect(
      engine.claimNextTurn({
        leaseOwner: 'worker-after-cancel',
        leaseMs: 30_000,
        conversationId: 'conv_cancel_res',
        nowMs: 1_700_000_005_000,
      }),
    ).toBeUndefined();

    // 3. Settled reservation cannot be cancelled -> coded CONFLICT
    const posted2 = engine.postMessage({
      conversationId: 'conv_cancel_res',
      operationId: 'op-cancel-test-2',
      authorKind: 'human',
      authorId: 'user',
      body: '@claude settle me first',
      nowMs: 1_700_000_006_000,
    });
    const settledClaim = engine.claimNextTurn({
      leaseOwner: 'worker-settle',
      leaseMs: 30_000,
      conversationId: 'conv_cancel_res',
      agentId: 'agent_claude',
      nowMs: 1_700_000_007_000,
    })!;
    engine.settleTurn({
      reservationId: settledClaim.reservation.id,
      outcome: 'finished',
      replyText: 'all done',
      nowMs: 1_700_000_008_000,
    });
    expectCollabCode(() => engine.cancelReservation(posted2.reservations[0]!.id), 'CONFLICT');
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { OrchestrationService } from '../orchestration/service.js';
import { Cancelled } from '../orchestration/fair-slots.js';
import { writeDurable } from '../orchestration/store.js';
import type { AppConfig } from '../config.js';
import type { DispatchRecord } from '../../shared/orchestration.js';
import { tmpDir } from './helpers.js';

/**
 * Quit while the pause holds a confirmed outbox entry (2026-11-20 cross-check, C2). An entry the pause sent back waits
 * 250 ms between attempts, in no slot's queue; stop() aborts the waiting ones and holds the confirmed entries. One whose hold
 * could not be written woke, asked for a slot the pause never gives, and Quit waited for it with no limit. Stand-ins only:
 * the runner's slots and the pause are this test's, the outbox is a real store in a temporary folder, nothing is sent.
 */
afterEach(() => { vi.useRealTimers(); });

describe('Quit while the pause holds a confirmed outbox entry between two attempts', () => {
  it('stop() settles when its hold cannot be written: the entry asks for no further slot', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let paused: string | undefined, failing = false, released = 0;
    const writer = (file: string, text: string) => { if (failing) throw new Error('synthetic refused write'); writeDurable(file, text); };
    const slots: string[] = [];
    const runner = {
      acquireSlot: (_spec: unknown, opts: { signal?: AbortSignal } = {}) => {
        slots.push(paused ? 'while paused' : 'open');
        // as the runner's slots while the pause holds: nobody is admitted, and only an abort ends the wait
        if (paused) return new Promise<() => void>((_resolve, reject) => { opts.signal?.addEventListener('abort', () => reject(new Cancelled()), { once: true }); });
        return Promise.resolve(() => { released++; });
      },
    };
    const ctx = { config: { dataDir: tmpDir('aos-orch-stop-') } as AppConfig, store: { appendEvent: () => undefined }, agents: {}, providers: { runner }, pause: { holding: () => paused } };
    const orch = new OrchestrationService(ctx as never, { writer, codexSessions: tmpDir('aos-orch-codex-') });
    const at = new Date().toISOString();
    // a confirmed entry, as approve() leaves it
    const rec = { id: 'dispatch-c2', idempotencyKey: 'c2', kind: 'nudge', correlationId: 'correlation-c2', projectId: 'project-c2', origin: 'user', source: { kind: 'user', label: 'Owner' }, target: { key: 'claude:target', provider: 'claude', sessionId: 'target', title: 'Target' }, route: 'relay', text: 'Held by the pause.', payloadHash: 'hash', targetFingerprint: 'fingerprint', permissions: 'read-only', writeCapable: false, state: 'approved', approval: { bindingHash: 'binding', requestedAt: at, expiresAt: at, bootId: orch.bootId, approvedAt: at }, attempts: [], receipts: [], work: { state: 'unknown' }, rev: 1, eventRev: 1, createdAt: at, updatedAt: at } as unknown as DispatchRecord;
    orch.store.mutate((s) => { s.dispatches.push(rec); });
    // the pause begins while its check runs: the slot is given back and it waits 250 ms before its next attempt
    (orch as unknown as { revalidate: () => Promise<{ ok: true }> }).revalidate = async () => { paused = 'Lattice Aspect is paused (holding new work), by the owner (a test).'; return { ok: true }; };
    (orch as unknown as { kick: (id: string) => void }).kick(rec.id);
    await vi.advanceTimersByTimeAsync(10);
    expect(released).toBe(1);
    expect(slots).toEqual(['open']);
    // Quit now, between the two attempts; the hold stop() makes cannot be written
    failing = true;
    let stopped = false;
    const stopping = orch.stop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(300);
    expect(slots, 'slots asked for').toEqual(['open']);
    expect(stopped, 'stop() settled').toBe(true);
    await stopping;
    // nothing could be written: it is still confirmed, and the next start holds it (start())
    expect(orch.store.get(rec.id)?.state).toBe('approved');
  });
});

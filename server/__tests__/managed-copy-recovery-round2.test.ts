import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
vi.mock('node:child_process', () => ({ spawn: () => { throw Error('UNEXPECTED PROVIDER'); }, spawnSync: () => { throw Error('UNEXPECTED PROCESS'); }, execFile: () => { throw Error('UNEXPECTED PROCESS'); } }));
import { tmpDir } from './helpers.js';
import { recoverCopy } from '../orchestration/recover-copy.js';
import { emptyOrchestration, OrchestrationStore } from '../orchestration/store.js';
import { encodeEventFrame, EVENT_FRAME_BYTES } from '../orchestration/event-frames.js';
import { lockDataFolder } from '../lib/data-lock.js';

function fixture() {
  const source = tmpDir(), output = path.join(tmpDir(), 'recovery'), state = emptyOrchestration(); state.schemaVersion = 4;
  state.managed.actions.push({ id: 'exact-action', key: 'exact-key', digest: 'exact-digest', kind: 'send', sessionId: 'exact-os', delivery: 'unknown', createdAt: 'fixture', updatedAt: 'fixture' });
  state.managed.sessions.push({ id: 'exact-os', key: 'managed:exact-os', version: 1, provider: 'codex', title: 'fixture', createdBy: 'user', kind: 'managed', cwd: 'C:\\fixture', binding: { nativeId: 'exact-native', executor: 'owned-process', writer: 'unknown', generation: 'exact-generation' }, execution: 'unknown', activeAction: 'exact-action', connection: 'disconnected', config: { policy: 'review', model: 'fixture', trustRuntime: true }, configVersion: 1, outcome: 'unreviewed', createdAt: 'fixture', updatedAt: 'fixture' });
  const dir = path.join(source, 'orchestration/managed-history'); fs.mkdirSync(dir, { recursive: true });
  const events = Array.from({ length: 100 }, (_, i) => ({ seq: i + 1, id: `e${i}`, sessionId: 'exact-os', actionId: 'exact-action', generation: 'exact-generation', kind: 'text' as const, observedAt: 'fixture', text: '漢字\\'.repeat(8000) }));
  state.managed.nextSeq = 101;
  fs.writeFileSync(path.join(source, 'orchestration/state.json'), JSON.stringify(state));
  const journal = path.join(dir, 'events.jsonl'); fs.writeFileSync(journal, encodeEventFrame({ events, nextSeq: 101 }));
  return { source, output, state, journal };
}
describe('round 2 explicit offline-copy recovery', () => {
  it('round 3 canonicalizes a prospective short-name destination before any write or source lock', async () => {
    const f = fixture(), alias = path.join(path.dirname(f.source), 'SOURC~1'), real = fs.realpathSync.native.bind(fs.realpathSync), exists = fs.existsSync.bind(fs), stat = fs.lstatSync.bind(fs);
    vi.spyOn(fs, 'existsSync').mockImplementation(((p: any) => String(p) === alias ? true : exists(p)) as any);
    vi.spyOn(fs, 'lstatSync').mockImplementation(((p: any, ...args: any[]) => (stat as any)(String(p) === alias ? f.source : p, ...args)) as any);
    vi.spyOn(fs.realpathSync, 'native').mockImplementation(((p: any, ...args: any[]) => (real as any)(String(p) === alias ? f.source : p, ...args)) as any);
    const write = vi.spyOn(fs, 'writeFileSync'), mkdir = vi.spyOn(fs, 'mkdirSync'), source = fs.readFileSync(f.journal);
    try { await expect(recoverCopy({ sourceCopy: f.source, output: path.join(alias, 'nested-output'), confirmOfflineCopy: true })).rejects.toThrow(/new, separate/); expect(write).not.toHaveBeenCalled(); expect(mkdir).not.toHaveBeenCalled(); expect(fs.readFileSync(f.journal).equals(source)).toBe(true); }
    finally { vi.restoreAllMocks(); }
  });
  it('reframes a valid oversized historical frame, preserving full rollback and exact command custody identities', async () => {
    const f = fixture(), before = fs.readFileSync(f.journal), hash = createHash('sha256').update(before).digest('hex'); expect(before.length).toBeGreaterThan(EVENT_FRAME_BYTES);
    const manifest = await recoverCopy({ sourceCopy: f.source, output: f.output, confirmOfflineCopy: true });
    expect(manifest.result).toMatchObject({ oversizedFrames: 1, nextSeq: 101, retainedEvents: 100 });
    expect(createHash('sha256').update(fs.readFileSync(f.journal)).digest('hex')).toBe(hash); expect(fs.readFileSync(path.join(manifest.rollback, 'orchestration/managed-history/events.jsonl')).equals(before)).toBe(true);
    const loaded = new OrchestrationStore(manifest.candidate); expect(loaded.readOnly).toBe(false); expect(loaded.state.managed.sessions).toEqual(f.state.managed.sessions); expect(loaded.state.managed.actions).toEqual(f.state.managed.actions);
    for (const line of fs.readFileSync(loaded.managedHistory.eventsFile, 'utf8').trimEnd().split('\n')) expect(Buffer.byteLength(line) + 1).toBeLessThanOrEqual(EVENT_FRAME_BYTES);
    for (const item of manifest.candidateFiles) expect(createHash('sha256').update(fs.readFileSync(path.join(manifest.candidate, item.path))).digest('hex')).toBe(item.sha256);
  }, 30_000);
  it.each(['checksum', 'partial', 'gap', 'missing-payload'])('refuses %s without writable empty output or original changes', async failure => {
    const f = fixture();
    if (failure === 'checksum') { const row = JSON.parse(fs.readFileSync(f.journal, 'utf8')); row.digest = 'bad'; fs.writeFileSync(f.journal, JSON.stringify(row) + '\n'); }
    if (failure === 'partial') fs.appendFileSync(f.journal, '{incomplete');
    if (failure === 'gap') { const row = JSON.parse(fs.readFileSync(f.journal, 'utf8')), data = JSON.parse(row.payload); data.events[0].seq = 2; fs.writeFileSync(f.journal, encodeEventFrame(data)); }
    if (failure === 'missing-payload') { const value = { ...f.state, managed: { ...f.state.managed, actions: [{ ...f.state.managed.actions[0], payloadRef: 'a'.repeat(64) }] } }; fs.writeFileSync(path.join(f.source, 'orchestration/state.json'), JSON.stringify(value)); }
    const before = fs.readFileSync(f.journal);
    await expect(recoverCopy({ sourceCopy: f.source, output: f.output, confirmOfflineCopy: true })).rejects.toThrow();
    expect(fs.readFileSync(f.journal).equals(before)).toBe(true); expect(fs.existsSync(path.join(f.output, 'RECOVERY-MANIFEST.json'))).toBe(false);
    if (fs.existsSync(path.join(f.output, 'candidate'))) expect(new OrchestrationStore(path.join(f.output, 'candidate')).readOnly).toBe(true);
  }, 30_000);
  it.each(['rollback-complete', 'candidate-copied', 'reframed', 'validated'])('power-loss-equivalent interruption at %s never marks candidate ready', async checkpoint => {
    const f = fixture();
    await expect(recoverCopy({ sourceCopy: f.source, output: f.output, confirmOfflineCopy: true, checkpoint: phase => { if (phase === checkpoint) throw Error('injected power loss'); } })).rejects.toThrow('injected power loss');
    expect(new OrchestrationStore(path.join(f.output, 'candidate')).readOnlyReason).toMatch(/unfinished offline recovery/); expect(fs.existsSync(path.join(f.output, 'RECOVERY-MANIFEST.json'))).toBe(false);
    expect(fs.readFileSync(path.join(f.output, 'rollback/orchestration/state.json'))).toEqual(fs.readFileSync(path.join(f.source, 'orchestration/state.json')));
  }, 30_000);
  it('requires copy acknowledgement and refuses an owned source before creating output', async () => {
    const f = fixture(); await expect(recoverCopy({ sourceCopy: f.source, output: f.output, confirmOfflineCopy: false })).rejects.toThrow(/confirm-offline-copy/);
    const release = await lockDataFolder(f.source);
    try { await expect(recoverCopy({ sourceCopy: f.source, output: f.output, confirmOfflineCopy: true })).rejects.toThrow(/Another Lattice Aspect/); expect(fs.existsSync(f.output)).toBe(false); } finally { await release(); }
  });
});

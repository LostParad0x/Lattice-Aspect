import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers.js';
import { HOT_LIMIT, ORCH_SCHEMA, OrchestrationStore, emptyOrchestration, writeDurable } from '../orchestration/store.js';
import { TRANSITIONS, bindingHash, canTransition, canonical, outcomeOf, toView, transition } from '../orchestration/dispatch.js';
import { Store } from '../store.js';
import { spawnSync } from 'node:child_process';
import { projectTree } from '../orchestration/service.js';
import type { DispatchState } from '../../shared/orchestration.js';
import { record } from './dispatch-fixture.js';

describe('outbox state machine', () => {
  it('allows only the transitions in its table, and bumps the revision on each', () => {
    const states = Object.keys(TRANSITIONS) as DispatchState[];
    for (const from of states) for (const to of states) expect(canTransition(from, to)).toBe(TRANSITIONS[from].includes(to));
    const r = record('dsp_a');
    transition(r, 'approved');
    expect(r).toMatchObject({ state: 'approved', rev: 2 });
    expect(() => transition(r, 'acknowledged')).toThrow(/cannot become acknowledged/);
    transition(r, 'dispatching');
    transition(r, 'delivery-unknown', { stateReason: 'no answer' });
    expect(r.stateReason).toBe('no answer');
    // an unknown delivery is settled by evidence or the owner’s verdict, never by sending again
    expect(canTransition('delivery-unknown', 'dispatching')).toBe(false);
    expect(canTransition('delivery-unknown', 'approved')).toBe(false);
    // finished entries stay finished
    for (const done of ['acknowledged', 'failed', 'cancelled'] as const) expect(TRANSITIONS[done]).toEqual([]);
  });

  it('derives the handoff outcome from transport, work and the verdict', () => {
    expect(outcomeOf(record('a', 'pending-approval'))).toBe('offered');
    expect(outcomeOf(record('a', 'held'))).toBe('offered');
    expect(outcomeOf(record('a', 'acknowledged'))).toBe('dispatched');
    expect(outcomeOf(record('a', 'acknowledged', { work: { state: 'working' } }))).toBe('awaiting-response');
    expect(outcomeOf(record('a', 'delivery-unknown'))).toBe('awaiting-response');
    expect(outcomeOf(record('a', 'acknowledged', { work: { state: 'replied' } }))).toBe('response-ready');
    expect(outcomeOf(record('a', 'failed'))).toBe('blocked');
    expect(outcomeOf(record('a', 'acknowledged', { resolution: { state: 'resolved', at: 'x' } }))).toBe('resolved');
    expect(toView(record('a', 'pending-approval'))).toMatchObject({ canApprove: true, canCancel: true, outcome: 'offered' });
    expect(toView(record('a', 'dispatching'))).toMatchObject({ canApprove: false, canCancel: false });
  });

  it('binds an approval to the action, payload, target identity, permissions, repository and service start', () => {
    const r = record('dsp_b', 'pending-approval', { refs: { tree: 't'.repeat(64), observedAt: 'x' } });
    const base = bindingHash(r, 'boot_1');
    expect(bindingHash(r, 'boot_1')).toBe(base);
    expect(bindingHash(r, 'boot_2')).not.toBe(base);
    for (const change of [{ payloadHash: 'q'.repeat(64) }, { targetFingerprint: 'g'.repeat(32) }, { permissions: 'other' }, { route: 'queue' as const }, { refs: { tree: 'u'.repeat(64), observedAt: 'x' } }, { target: { ...r.target, key: 'claude:other' } }]) {
      expect(bindingHash({ ...r, ...change }, 'boot_1'), JSON.stringify(change)).not.toBe(base);
    }
    expect(canonical({ b: 1, a: [2, { d: 3, c: undefined }] })).toBe('{"a":[2,{"d":3}],"b":1}');
  });
});

describe('outbox store', () => {
  it('starts empty, writes durably with a backup, and loads what it wrote', () => {
    const dir = tmpDir('aos-orch-');
    const s = new OrchestrationStore(dir);
    expect(s.state.dispatches).toEqual([]);
    s.mutate((st) => st.dispatches.push(record('dsp_1')));
    s.mutate((st) => st.dispatches.push(record('dsp_2')));
    expect(fs.existsSync(path.join(dir, 'orchestration', 'state.json.bak'))).toBe(true);
    const again = new OrchestrationStore(dir);
    expect(again.state.dispatches.map((d) => d.id)).toEqual(['dsp_1', 'dsp_2']);
    expect(again.recovery).toEqual([]);
    // no temp files are left behind
    expect(fs.readdirSync(path.join(dir, 'orchestration')).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });

  it('undoes an in-memory change when it cannot be saved, so the caller never acts on unsaved state', () => {
    const dir = tmpDir('aos-orch-');
    let fail = false;
    const s = new OrchestrationStore(dir, (file, text) => {
      if (fail) throw new Error('disk full');
      writeDurable(file, text);
    });
    s.mutate((st) => st.dispatches.push(record('dsp_1')));
    const before = fs.readFileSync(s.file, 'utf8');
    fail = true;
    expect(() => s.mutate((st) => transition(st.dispatches[0]!, 'approved'))).toThrow('disk full');
    expect(s.state.dispatches[0]!.state).toBe('pending-approval');
    expect(fs.readFileSync(s.file, 'utf8')).toBe(before);
  });

  it('recovers from a torn state file through its backup, and sets unreadable files aside rather than deleting them', () => {
    const dir = tmpDir('aos-orch-');
    const s = new OrchestrationStore(dir);
    s.mutate((st) => st.dispatches.push(record('dsp_1')));
    s.mutate((st) => st.dispatches.push(record('dsp_2')));
    fs.writeFileSync(s.file, '{"schemaVersion":1,"dispatches":[{"id":"dsp_1"'); // a write cut short
    const r = new OrchestrationStore(dir);
    expect(r.state.dispatches.map((d) => d.id)).toEqual(['dsp_1']); // the backup from before the last change
    expect(r.recovery.join(' ')).toMatch(/loaded the backup/);
    expect(fs.readdirSync(r.dir).some((f) => f.startsWith('state.json.unreadable-'))).toBe(true);
    // Both unreadable: preserve both and fence all writes instead of forgetting command identity.
    const d2 = tmpDir('aos-orch-');
    fs.mkdirSync(path.join(d2, 'orchestration'), { recursive: true });
    fs.writeFileSync(path.join(d2, 'orchestration', 'state.json'), 'not json');
    fs.writeFileSync(path.join(d2, 'orchestration', 'state.json.bak'), 'also not json');
    const e = new OrchestrationStore(d2);
    expect(e.state.dispatches).toEqual([]);
    expect(e.readOnly).toBe(true);
    expect(() => e.save()).toThrow(/fenced/);
    expect(e.recovery.join(' ')).toMatch(/preserved.*fenced/);
    expect(fs.readdirSync(e.dir).filter((f) => f.includes('.unreadable-')).length).toBe(2);
  });

  it('never overwrites a file written by a newer build, and migrates an older one with a copy', () => {
    const dir = tmpDir('aos-orch-');
    fs.mkdirSync(path.join(dir, 'orchestration'), { recursive: true });
    const newer = JSON.stringify({ schemaVersion: ORCH_SCHEMA + 1, dispatches: [record('dsp_future')], somethingNew: true });
    fs.writeFileSync(path.join(dir, 'orchestration', 'state.json'), newer);
    const s = new OrchestrationStore(dir);
    expect(s.readOnly).toBe(true);
    expect(s.readOnlyReason).toMatch(/newer Lattice Aspect/);
    expect(() => s.save()).toThrow(/newer Lattice Aspect/);
    expect(fs.readFileSync(s.file, 'utf8')).toBe(newer);
    // schema 0 (no version): migrated, and the old file kept beside it
    const d0 = tmpDir('aos-orch-');
    fs.mkdirSync(path.join(d0, 'orchestration'), { recursive: true });
    fs.writeFileSync(path.join(d0, 'orchestration', 'state.json'), JSON.stringify({ dispatches: [record('dsp_old')] }));
    const m = new OrchestrationStore(d0);
    expect(m.state.schemaVersion).toBe(ORCH_SCHEMA);
    expect(m.state.dispatches.map((d) => d.id)).toEqual(['dsp_old']);
    expect(m.state.attentionMarks).toEqual({});
    expect(fs.existsSync(path.join(d0, 'orchestration', 'state.json.v0.bak'))).toBe(true);
    expect(m.recovery.join(' ')).toMatch(/Migrated the outbox from schema 0/);
  });

  it('moves finished records beyond the hot set to an append-only archive, and reads it back from the end', () => {
    const dir = tmpDir('aos-orch-');
    const s = new OrchestrationStore(dir);
    s.mutate((st) => {
      for (let i = 0; i < HOT_LIMIT + 5; i++) st.dispatches.push(record(`dsp_${String(i).padStart(4, '0')}`, i < 10 ? 'acknowledged' : 'pending-approval', { updatedAt: new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString() }));
    });
    expect(s.archiveOld()).toBe(5);
    expect(s.state.dispatches).toHaveLength(HOT_LIMIT);
    // only finished ones move, oldest first; unfinished ones never do
    expect(s.state.dispatches.some((d) => d.id === 'dsp_0000')).toBe(false);
    expect(s.state.dispatches.some((d) => d.id === 'dsp_0005')).toBe(true);
    expect(s.readArchive(10).map((d) => d.id)).toEqual(['dsp_0004', 'dsp_0003', 'dsp_0002', 'dsp_0001', 'dsp_0000']);
    // a torn last line in the archive is skipped
    fs.appendFileSync(s.archiveFile, '{"id":"dsp_torn"');
    expect(s.readArchive(10).map((d) => d.id)).not.toContain('dsp_torn');
  });

  it('leaves the workspace file and its schema alone (an older build still reads it)', () => {
    const dir = tmpDir('aos-orch-');
    const ws = new Store(dir);
    ws.mutate((st) => st.projects.push({ id: 'proj_1', name: 'P', kind: 'code', description: '', tags: [], archived: false, createdAt: 'x', updatedAt: 'x' }));
    const before = fs.readFileSync(ws.workspaceFile, 'utf8');
    const s = new OrchestrationStore(dir);
    s.mutate((st) => st.dispatches.push(record('dsp_1')));
    expect(fs.readFileSync(ws.workspaceFile, 'utf8')).toBe(before);
    expect(JSON.parse(before).schemaVersion).toBe(2);
    expect(emptyOrchestration().schemaVersion).toBe(ORCH_SCHEMA);
  });

  it('finds which event ids are already logged, from the end of the log only', () => {
    const dir = tmpDir('aos-orch-');
    const ws = new Store(dir);
    ws.appendEvent({ id: 'ev_dsp_1_r2', type: 'dispatch.approved', entityType: 'dispatch', entityId: 'dsp_1', actor: { kind: 'system', name: 't' }, summary: 's' });
    expect([...ws.eventIdsPresent(['ev_dsp_1_r2', 'ev_dsp_1_r3'])]).toEqual(['ev_dsp_1_r2']);
  });
});

describe('a project repository is only one rooted at the project folder', () => {
  it('uses the folder’s own repository, and names a parent repository instead of borrowing its facts', () => {
    const parent = tmpDir('aos-repo-');
    spawnSync('git', ['init', '-q'], { cwd: parent, windowsHide: true });
    const sub = path.join(parent, 'project');
    fs.mkdirSync(sub);
    expect(projectTree(parent).tree?.root).toBeTruthy();
    const inner = projectTree(sub);
    expect(inner.tree).toBeUndefined();
    expect(inner.outer && path.resolve(inner.outer).toLowerCase()).toBe(path.resolve(parent).toLowerCase());
    expect(projectTree(undefined)).toEqual({});
  });
});

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN VERSION RECORD FIXTURES'); } }));
vi.mock('../providers/common.js', async original => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { fileVersionReport, forgetRuntimeVersions, programOf, reportRuntimeVersion, RuntimeVersions, runtimeVersions, RUNTIME_VERSIONS_SCHEMA, versionNotice, type VersionReport } from '../agents/managed/runtime-versions.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { OwnedProcessIdentity } from '../../shared/unified.js';
import { submitLikeARuntime, testApp, tmpDir, waitFor } from './helpers.js';

/**
 * The shared record of the versions each runtime ran (2026-11-11, runtime-versions.ts): kept in the data folder with a schema
 * version, written crash-safely, a newer build's file left untouched; one notice on the first turn on a version; and the
 * one call an adapter makes. Stand-ins only: no runtime process is started.
 */
const report = (over: Partial<VersionReport> = {}): VersionReport => ({ runtime: 'antigravity', binary: 'C:\\Users\\x\\AppData\\Local\\agy\\bin\\agy.exe', version: '1.6.0', checks: { result: 'passed' }, ...over });

describe('the record of versions seen', () => {
  it('keeps each version per runtime and binary with when it was first and last seen, its turns and its checks; it survives a restart', () => {
    const dir = tmpDir('aos-versions-'); let now = Date.parse('2026-11-11T10:00:00Z');
    const record = new RuntimeVersions(dir, { now: () => now });
    expect(record.list()).toEqual([]);
    expect(record.turn(report()).first).toBe(true);
    now += 60_000;
    expect(record.turn(report()).first).toBe(false);
    now += 60_000;
    // a check that refused a turn: seen with that refusal and its checks, no turn counted
    record.refusedOn(report({ version: '1.7.0', checks: { result: 'missing', missing: ['--settings'] }, refused: true, reason: 'agy 1.7.0 does not list --settings' }));
    const file = JSON.parse(fs.readFileSync(path.join(dir, 'runtime-versions.json'), 'utf8'));
    expect(file.schemaVersion).toBe(RUNTIME_VERSIONS_SCHEMA);
    // a restart: a new record reads the same file
    const again = new RuntimeVersions(dir);
    expect(again.list('antigravity')).toEqual([
      { runtime: 'antigravity', binary: report().binary, version: '1.7.0', firstSeen: '2026-11-11T10:02:00.000Z', lastSeen: '2026-11-11T10:02:00.000Z', turns: 0, checks: { result: 'missing', at: '2026-11-11T10:02:00.000Z', missing: ['--settings'] }, refused: { at: '2026-11-11T10:02:00.000Z', turns: 1, reason: 'agy 1.7.0 does not list --settings', missing: ['--settings'] } },
      { runtime: 'antigravity', binary: report().binary, version: '1.6.0', firstSeen: '2026-11-11T10:00:00.000Z', lastSeen: '2026-11-11T10:01:00.000Z', turns: 2, firstTurnAt: '2026-11-11T10:00:00.000Z', lastTurnAt: '2026-11-11T10:01:00.000Z', checks: { result: 'passed', at: '2026-11-11T10:01:00.000Z' } },
    ]);
    // after the restart the version already has a turn: no second first turn
    expect(again.turn(report()).first).toBe(false);
    // the same version on another binary is a version this runtime has had a turn on; another runtime's is not
    expect(again.turn(report({ binary: 'D:\\agy\\agy.exe' })).first).toBe(false);
    expect(again.turn(report({ runtime: 'grok', version: '1.6.0' })).first).toBe(true);
    expect(again.find('antigravity', 'c:\\users\\x\\appdata\\local\\agy\\bin\\AGY.EXE', '1.6.0')?.turns).toBe(process.platform === 'win32' ? 3 : undefined);
  });

  it('a file written by a newer build is left untouched and the record is kept in memory; a file that cannot be read falls back to its copy', () => {
    const dir = tmpDir('aos-versions-newer-'), file = path.join(dir, 'runtime-versions.json');
    const newer = JSON.stringify({ schemaVersion: RUNTIME_VERSIONS_SCHEMA + 1, versions: [], somethingNew: true });
    fs.writeFileSync(file, newer);
    const record = new RuntimeVersions(dir);
    expect(record.readOnly).toBe(true);
    expect(record.readOnlyReason).toMatch(/newer Lattice Aspect \(schema 2; this build reads 1\)\. It is left untouched/);
    expect(record.turn(report()).first).toBe(true);
    expect(record.turn(report()).first).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(newer);
    // a torn file: its .bak (the previous write) is read
    const dir2 = tmpDir('aos-versions-torn-'), file2 = path.join(dir2, 'runtime-versions.json');
    const first = new RuntimeVersions(dir2);
    first.turn(report()); first.turn(report({ version: '1.6.1' }));
    fs.writeFileSync(file2, '{"schemaVersion":1,"versions":[{"runt');
    expect(new RuntimeVersions(dir2).list().map(v => v.version)).toEqual(['1.6.0']);
  });

  it('is bounded: at most twenty versions per binary, the oldest going first', () => {
    const dir = tmpDir('aos-versions-bound-'); let now = Date.parse('2026-11-11T10:00:00Z');
    const record = new RuntimeVersions(dir, { now: () => (now += 1000) });
    for (let i = 0; i < 25; i++) record.turn(report({ version: `1.${i}.0` }));
    const kept = record.list('antigravity').map(v => v.version);
    expect(kept).toHaveLength(20);
    expect(kept).not.toContain('1.0.0');
    expect(kept[0]).toBe('1.24.0');
  });

  it('the one call an adapter makes never throws, ignores an empty version, and names the program as run', () => {
    const got: VersionReport[] = [];
    reportRuntimeVersion({ runtimeVersion: (r) => { got.push(r); } }, report({ version: '  1.6.0\n' }));
    reportRuntimeVersion({ runtimeVersion: () => { throw new Error('a broken record'); } }, report());
    reportRuntimeVersion({}, report());
    reportRuntimeVersion({ runtimeVersion: (r) => { got.push(r); } }, report({ version: ' ' }));
    expect(got).toEqual([report()]);
    expect(programOf({ path: 'C:\\x\\agy.exe' })).toBe('C:\\x\\agy.exe');
    expect(programOf({ path: 'C:\\node.exe', prefixArgs: ['C:\\v\\index.js'], identityFiles: ['C:\\cursor-agent\\cursor-agent.cmd'] })).toBe('C:\\cursor-agent\\cursor-agent.cmd');
    expect(programOf({ path: 'C:\\node.exe', prefixArgs: ['C:\\stand-in.cjs'] })).toBe('C:\\stand-in.cjs');
  });

  it('files a turn as a turn with one notice the first time, and a refused check as a version seen with no notice', () => {
    const record = new RuntimeVersions(tmpDir('aos-versions-file-'));
    expect(fileVersionReport(record, report({ version: '1.7.0', checks: { result: 'missing', missing: ['--sandbox'] }, refused: true, reason: 'refused' }))).toEqual({});
    expect(fileVersionReport(record, report()).notice).toEqual(versionNotice(report()));
    expect(fileVersionReport(record, report())).toEqual({});
    expect(versionNotice(report())).toEqual({ kind: 'diagnostic', text: 'First turn on agy 1.6.0; its checks passed.', detail: { versionNotice: { runtime: 'antigravity', version: '1.6.0' } } });
    expect(versionNotice(report({ runtime: 'local-hermes', version: '0.24.0', checks: undefined })).text).toBe('First turn on Hermes 0.24.0; it identified itself and confirmed its mode before input.');
  });

  // review of 2026-11-11: three results, never "passed" for what was not read; no path in the notice; Codex's schema
  it('says how the checks went three ways, the result first, and never puts the binary\'s path in the notice', () => {
    expect(versionNotice(report({ checks: { result: 'unchecked', unread: ['--help: no answer within 15 s'] } })).text).toBe('First turn on agy 1.6.0; its options were not checked against its help (--help: no answer within 15 s).');
    expect(versionNotice(report({ checks: { result: 'missing', missing: ['--add-dir'] } })).text).toBe('First turn on agy 1.6.0; its help does not list --add-dir.');
    expect(versionNotice(report({ runtime: 'codex', version: '0.167.0', checks: { result: 'missing', missing: ['the request app/installed'] } })).text).toBe('First turn on Codex 0.167.0; its schema does not offer everything its adapter uses (the request app/installed).');
    expect(JSON.stringify(versionNotice(report()))).not.toContain('agy.exe');
  });

  it('a build that could not be driven is recorded as seen with that fallback and the build the turn ran on, no turn counted', () => {
    const record = new RuntimeVersions(tmpDir('aos-versions-fallback-'));
    expect(fileVersionReport(record, report({ runtime: 'claude', binary: 'C:\\Users\\x\\.local\\bin\\claude.exe', version: '2.1.322', fallback: { reason: 'it refused --restricted, which this turn passes', ranOn: '2.1.285' } }))).toEqual({});
    expect(record.list('claude')[0]).toMatchObject({ version: '2.1.322', turns: 0, fallback: { turns: 1, reason: 'it refused --restricted, which this turn passes', ranOn: '2.1.285' } });
    expect(record.list('claude')[0]!.firstTurnAt).toBeUndefined();
  });

  it('reads back only entries in their own shape: a hand-edited check, refusal or fallback cannot break what System shows', () => {
    const dir = tmpDir('aos-versions-shape-'), at = '2026-11-11T10:00:00.000Z';
    const entry = { runtime: 'grok', binary: 'C:\\g.exe', version: '1.1.0', firstSeen: at, lastSeen: at, turns: 2 };
    fs.writeFileSync(path.join(dir, 'runtime-versions.json'), JSON.stringify({ schemaVersion: 1, versions: [
      { ...entry, checks: { passed: true, at } },
      { ...entry, version: '1.2.0', checks: { result: 'missing', at, missing: 'not a list' }, refused: { at, turns: 'x', reason: 'r' }, fallback: 'nope' },
      { ...entry, version: '1.3.0', turns: -4, checks: { result: 'unchecked', at, unread: ['--help: x', 7] } },
      { runtime: 'grok', binary: 'C:\\g.exe' },
    ] }));
    const list = new RuntimeVersions(dir).list('grok');
    expect(list.map(v => v.version).sort()).toEqual(['1.1.0', '1.2.0', '1.3.0']);
    expect(list.find(v => v.version === '1.1.0')!.checks).toBeUndefined();
    expect(list.find(v => v.version === '1.2.0')).toEqual({ ...entry, version: '1.2.0', checks: { result: 'missing', at } });
    expect(list.find(v => v.version === '1.3.0')).toMatchObject({ turns: 0, checks: { result: 'unchecked', unread: ['--help: x'] } });
  });
});

// ---------------------------------------------------------------- in the managed service

const identity: OwnedProcessIdentity = { pid: 700301, createdAt: '133700000000000301', executable: 'C:\\synthetic\\runtime.exe' };
/** A stand-in runtime that reports the version it runs on, as the adapters do once a turn's input has gone. */
class Versioned implements RuntimeAdapter {
  id = 'versioned-stand-in'; version = '1.6.0'; received: RuntimeSpec[] = [];
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.received.push(spec);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; });
    sink.process?.(identity);
    // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there), its version
    // reported once its input has gone, and its reply after that
    const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => {
      reportRuntimeVersion(sink, { runtime: 'antigravity', binary: 'C:\\stand-in\\agy.exe', version: this.version, checks: { result: 'passed' } });
      sink.identified?.(spec.nativeId ?? `native-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`);
    });
    setTimeout(() => void submitted.then((ok) => { if (!ok) return; sink.event({ kind: 'text', text: 'done', nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); exit(); }), 5);
    return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => { finish({ state: 'interrupted' }); exit(); return 'stand-in'; } };
  }
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function service(h: ReturnType<typeof testApp>, adapter: Versioned) {
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, attachments: h.ctx.attachments, adapters: { antigravity: adapter }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
  h.ctx.agents.managed = managed;
  cleanup.push(async () => { await managed.shutdown(); managed.detachForQuit(false); });
  return managed;
}

describe('the record in the managed service', () => {
  it('the first turn on a version says so once in the conversation; the record survives a restart; the agent\'s stored configuration is untouched', async () => {
    const h = testApp(); h.ctx.rooms.stop();
    const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd);
    h.ctx.store.state.projects.push({ id: 'v-project', name: 'Versions', rootPath: cwd, archived: false } as never);
    const adapter = new Versioned(), managed = service(h, adapter);
    const config = { model: 'gemini-fixture', policy: 'review' as const, access: 'standard' as const, network: 'on' as const, trustRuntime: true as const };
    const s = managed.create({ provider: 'antigravity', projectId: 'v-project', idempotencyKey: randomUUID(), config });
    const stored = structuredClone({ config: managed.get(s.id).config, configVersion: managed.get(s.id).configVersion });
    const notices = () => managed.snapshot(s.id).events.filter(e => e.detail?.versionNotice);
    for (let i = 0; i < 2; i++) {
      await managed.send(s.id, { idempotencyKey: randomUUID(), text: `turn ${i}` });
      await waitFor(() => managed.get(s.id).execution === 'finished' && adapter.received.length === i + 1 ? true : undefined, 20_000);
    }
    expect(notices().map(e => e.text)).toEqual(['First turn on agy 1.6.0; its checks passed.']);
    const file = path.join(h.config.dataDir, 'runtime-versions.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).versions).toEqual([expect.objectContaining({ runtime: 'antigravity', version: '1.6.0', turns: 2 })]);
    expect(runtimeVersions(h.config.dataDir).list('antigravity')[0]).toMatchObject({ version: '1.6.0', turns: 2 });
    // a restart: the record is read again from its file; the same version brings no second notice, a new one does
    forgetRuntimeVersions();
    await managed.send(s.id, { idempotencyKey: randomUUID(), text: 'turn 2' });
    await waitFor(() => managed.get(s.id).execution === 'finished' && adapter.received.length === 3 ? true : undefined, 20_000);
    expect(notices()).toHaveLength(1);
    adapter.version = '1.7.0';
    await managed.send(s.id, { idempotencyKey: randomUUID(), text: 'turn 3' });
    await waitFor(() => managed.get(s.id).execution === 'finished' && adapter.received.length === 4 ? true : undefined, 20_000);
    expect(notices().map(e => e.text)).toEqual(['First turn on agy 1.6.0; its checks passed.', 'First turn on agy 1.7.0; its checks passed.']);
    // nothing of this touches what the owner set for the agent
    expect({ config: managed.get(s.id).config, configVersion: managed.get(s.id).configVersion }).toEqual(stored);
    expect(adapter.received.every(spec => JSON.stringify(spec.config) === JSON.stringify(stored.config))).toBe(true);
    // the catalog (New agent) names the release last seen on a turn here, read from the same record
    expect((await managed.catalog('antigravity')).version).toBe('agy 1.7.0 headless');
  }, 60_000);
});

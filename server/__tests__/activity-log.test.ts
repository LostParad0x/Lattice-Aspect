import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { testConfig, tmpDir } from './helpers.js';
import { claude, writeJsonl } from './activity-fixture.js';
import { ActivityLog } from '../activity/log.js';
import { ActivityService } from '../activity/service.js';
import { AgentService } from '../agents/service.js';
import { createContext } from '../app.js';
import { resetPathMemos } from '../activity/paths.js';
import type { ActivityEvent } from '../../shared/activity.js';

const ev = (i: number, rev = 1) => ({ id: `e${i}`, at: new Date().toISOString(), rev, summary: 'x'.repeat(100) }) as unknown as ActivityEvent;

describe('the activity event log', () => {
  it('skips an unchanged final save only after the state and event log were flushed together', () => {
    const writer = vi.fn((file: string, text: string) => fs.writeFileSync(file, text));
    const log = new ActivityLog(tmpDir('aos-actlog-'), writer);
    log.append([ev(1)]);
    log.saveState();
    log.saveState();
    expect(writer).toHaveBeenCalledTimes(1);
    log.state.runs.push({ startedAt: new Date(1).toISOString(), lastTickAt: new Date(1).toISOString() });
    log.saveState();
    log.state.runs[0]!.lastTickAt = new Date(2).toISOString();
    log.saveState();
    expect(writer).toHaveBeenCalledTimes(3);
    log.append([ev(2)]);
    writer.mockImplementationOnce(() => { throw new Error('disk busy'); });
    expect(() => log.saveState()).toThrow('disk busy');
    log.saveState();
    expect(writer).toHaveBeenCalledTimes(5);
    fs.unlinkSync(log.stateFile);
    log.saveState();
    expect(writer).toHaveBeenCalledTimes(6);
    expect(JSON.parse(fs.readFileSync(log.stateFile, 'utf8')).runs).toEqual(log.state.runs);
  });

  it('keeps the exact last quiet tick without replacing the checkpoint and ignores stale or damaged observations', () => {
    const dir = tmpDir('aos-actlog-'), log = new ActivityLog(dir);
    const start = new Date(1000).toISOString(), end = new Date(5000).toISOString();
    log.state.runs.push({ startedAt: start, lastTickAt: start });
    log.state.cursors.x = { file: 'x', sessionId: '1', provider: 'claude', offset: 12, size: 12, state: 'reading', firstObservedAt: start, lastReadAt: start };
    log.saveState();
    const original = fs.readFileSync(log.stateFile, 'utf8');
    log.state.runs[0]!.lastTickAt = end;
    log.state.cursors.x.lastReadAt = end;
    log.saveState(true);
    expect(fs.readFileSync(log.stateFile, 'utf8')).toBe(original);
    expect(new ActivityLog(dir).state).toEqual(log.state);
    const note = path.join(log.dir, 'last-observation.json'), text = fs.readFileSync(note, 'utf8');
    fs.writeFileSync(note, text.slice(0, -1));
    expect(new ActivityLog(dir).state).toEqual(JSON.parse(original));
    fs.writeFileSync(note, text);
    log.state.runs[0]!.lastTickAt = new Date(6000).toISOString();
    log.state.cursors.x.offset = 20;
    log.saveState(true);
    expect(JSON.parse(fs.readFileSync(log.stateFile, 'utf8')).cursors.x.offset).toBe(20);
    expect(new ActivityLog(dir).state).toEqual(log.state);
  });

  it('compacts when it has grown, not on every save once the live events alone pass the size limit', () => {
    const log = new ActivityLog(tmpDir('aos-actlog-'), undefined, { compactBytes: 20_000 });
    const live = Array.from({ length: 300 }, (_, i) => ev(i));
    log.append(live);
    // about 40 KB of live events, never compacted: past the limit
    expect(log.needsCompaction(live.length)).toBe(true);
    log.compact(live);
    // the live events alone are still past the limit, and that is no reason to rewrite them on the next tick
    expect(log.logBytes()).toBeGreaterThan(20_000);
    expect(log.needsCompaction(live.length)).toBe(false);
    // new revisions appended until the log has doubled: compacted again
    while (log.logBytes() <= log.compactedBytes * 2) log.append(live.slice(0, 50).map((e, i) => ev(i, 2)));
    expect(log.needsCompaction(live.length)).toBe(true);
    log.compact(live);
    expect(log.needsCompaction(live.length)).toBe(false);
  });

  it('a log loaded at start counts at its size, so the first check after a start does not rewrite it (2026-11-20)', () => {
    const dir = tmpDir('aos-actlog-'), live = Array.from({ length: 300 }, (_, i) => ev(i));
    const before = new ActivityLog(dir, undefined, { compactBytes: 20_000 });
    before.append(live);
    before.compact(live);
    const after = new ActivityLog(dir, undefined, { compactBytes: 20_000 });
    const loaded = after.loadEvents(0);
    expect(loaded.size).toBe(300);
    expect(after.compactedBytes).toBe(after.logBytes());
    expect(after.logBytes()).toBeGreaterThan(20_000);
    expect(after.needsCompaction(loaded.size)).toBe(false);
  });
});

describe('a transcript that ends in an incomplete record', () => {
  const sid = (n: number) => `${String(n).padStart(8, 'b')}-1111-4222-8333-${String(n).padStart(12, '0')}`;

  it('is not read again until it changes, so the transcripts after it are read; once complete, its record is read (2026-11-20)', async () => {
    resetPathMemos();
    const { config } = testConfig();
    const dirs = { claudeProjects: path.join(config.dataDir, '..', 'cp'), codexSessions: path.join(config.dataDir, '..', 'cs') };
    fs.mkdirSync(dirs.codexSessions, { recursive: true });
    const proj = path.join(config.dataDir, '..', 'p');
    fs.mkdirSync(proj, { recursive: true });
    const t0 = Date.now() - 5 * 60_000;
    const small = path.join(dirs.claudeProjects, 'C--p', `${sid(1)}.jsonl`), big = path.join(dirs.claudeProjects, 'C--p', `${sid(2)}.jsonl`);
    writeJsonl(small, [claude.call('toolu_s1', 'Read', { file_path: path.join(proj, 'a.ts') }, t0, proj)]);
    writeJsonl(big, [claude.call('toolu_b1', 'Read', { file_path: path.join(proj, 'b.ts') }, t0, proj)]);
    // the big one's last record is still being written: 300 KB with no line end yet, more than a tick's budget here
    const tail = JSON.stringify(claude.call('toolu_b2', 'Read', { file_path: path.join(proj, 'c.ts') }, t0 + 2, proj, { pad: 'x'.repeat(300_000) }));
    fs.appendFileSync(big, tail.slice(0, -10));
    // the big transcript is the newest, so it is read first each tick
    const order = () => { const old = new Date(Date.now() - 120_000); fs.utimesSync(small, old, old); fs.utimesSync(big, new Date(), new Date()); };
    order();
    const ctx = createContext(config, { seedReal: false, activityBackground: false });
    const agents = new AgentService({ config, store: ctx.store, providers: ctx.providers }, dirs, async () => []);
    const s = new ActivityService({ config, store: ctx.store, agents, graphs: ctx.graphs, providers: ctx.providers }, { dirs, budgetBytes: 200 * 1024 });
    const calls = async () => (await s.feed({ windowMin: 60, limit: 50 })).events.map((e) => e.callId).filter(Boolean).sort();
    await s.collect({ force: true });
    expect(await calls()).toEqual(['toolu_b1', 'toolu_s1']);
    writeJsonl(small, [claude.call('toolu_s2', 'Read', { file_path: path.join(proj, 'd.ts') }, t0 + 3, proj)], true);
    order();
    // this tick reads the incomplete record to the end and spends its budget on it
    await s.collect({ force: true });
    // the next does not read those bytes again, so the small transcript's new record is read
    const opens = vi.spyOn(fs, 'openSync');
    await s.collect({ force: true });
    expect(opens.mock.calls.filter(([f]) => path.resolve(String(f)) === path.resolve(big))).toHaveLength(0);
    opens.mockRestore();
    expect(await calls()).toEqual(['toolu_b1', 'toolu_s1', 'toolu_s2']);
    // the record completed: the file grew, so it is read
    fs.appendFileSync(big, `${tail.slice(-10)}\n`);
    order();
    await s.collect({ force: true });
    expect(await calls()).toEqual(['toolu_b1', 'toolu_b2', 'toolu_s1', 'toolu_s2']);
    await s.stop();
  }, 30000);
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { dayOf, type TokenUsageReport } from '../../shared/usage-tokens.js';
import { analyticsReport, nativeKey, type ActionStamp, type Attribution } from '../platform/usage-evidence.js';
import { poolOpenCode, readOpenCode } from '../platform/usage-opencode.js';

const now = new Date().setHours(13, 0, 0, 0), today = dayOf(now);
const source: Attribution = { projects: [{ id: 'project', name: 'Fixture', rootPath: 'C:\\Fixture' }] };
const files: string[] = [];
afterEach(() => { for (const d of files.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
function fixture(modern = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-opencode-'));
  files.push(dir);
  const file = path.join(dir, 'example.db');
  const db = new DatabaseSync(file);
  try {
    const session = modern ? 'session_v2' : 'session', message = modern ? 'session_message' : 'message';
    db.exec('CREATE TABLE ' + session + '(id TEXT PRIMARY KEY, directory TEXT); CREATE TABLE ' + message +
      '(session_id TEXT, time_created INTEGER, ' + (modern ? 'type TEXT,' : '') + ' data TEXT)');
    db.prepare('INSERT INTO ' + session + ' VALUES (?,?)').run('secretSession', 'C:\\Fixture\\Private');
    const insert = db.prepare('INSERT INTO ' + message + ' VALUES (?,?, ' + (modern ? '?,' : '') + ' ?)');
    const add = (at: number, role: string, n: number) => insert.run('secretSession', at, ...(modern ? [role] : []), JSON.stringify({
      role, ...(modern ? { model: { id: 'demo' } } : { modelID: 'demo' }), text: 'SENSITIVE', cost: 9,
      tokens: { input: n, output: 4, reasoning: 1, cache: { read: 20, write: 5 } } }));
    add(now - 1, 'assistant', 10);
    add(now - 2, 'user', 10);
    add(now - 3, 'assistant', -1);
    add(now + 100, 'assistant', 10);
    add(now - 100 * 86400000, 'assistant', 10);
  } finally { db.close(); }
  return file;
}
const direct = () => analyticsReport({ checkedAt: new Date(now).toISOString(), schemaVersion: 1, days: 90,
  names: {} as TokenUsageReport['names'], rows: [] }, [], [], source);
describe('OpenCode supplemental counters', () => {
  it.each([true, false])('reads external observations with schema v2=%s, with no source changes or transcripts', async modern => {
    const file = fixture(modern);
    const before = fs.readFileSync(file);
    const result = await readOpenCode(file, source, now, () => false);
    expect(result).toMatchObject({ status: 'partial', skipped: 1 });
    expect(result.facts).toHaveLength(1);
    expect(result.facts[0]).toMatchObject({ projectId: 'project', model: 'demo', counted: 1, turns: 0, input: 10, output: 5, total: 40 });
    expect(JSON.stringify(result)).not.toMatch(/SENSITIVE|secretSession|Private|reportedCostUsd/);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    const data = direct();
    poolOpenCode(data, result, source, []);
    expect(data.report.rows[0]?.runtimes.opencode?.total).toBe(40);
  });
  it('honours inclusive output and skips inconsistent reported totals', async () => {
    const file = fixture();
    const set = (n: number) => {
      const db = new DatabaseSync(file);
      try { db.prepare("UPDATE session_message SET data=json_set(data, '$.tokens.total', ?)").run(n); }
      finally { db.close(); }
    };
    set(39);
    expect((await readOpenCode(file, source, now, () => false)).facts[0]).toMatchObject({ total: 39, output: 4, reasoning: 1 });
    set(77);
    expect((await readOpenCode(file, source, now, () => false)).facts).toHaveLength(0);
  });
  it('does not double count linked sessions, uncertain days, or legacy activity', async () => {
    const result = await readOpenCode(fixture(), source, now, () => false);
    expect(result.facts).toHaveLength(1);
    const a: ActionStamp = { day: today, turns: 1, counted: 0, runtime: 'opencode', end: now };
    for (const stamp of [a, { ...a, native: nativeKey('opencode', 'secretSession') }]) {
      const data = direct();
      poolOpenCode(data, result, source, [stamp]);
      expect(data.facts).toHaveLength(0);
    }
    const data = direct();
    data.facts.push({ ...a, legacy: true });
    poolOpenCode(data, result, source, []);
    expect(data.facts).toHaveLength(1);
    const other = direct();
    poolOpenCode(other, result, source, [{ ...a, native: nativeKey('opencode', 'other') }]);
    expect(other.facts).toHaveLength(1);
  });
  it('reserves every day of an unlinked turn, including replies created before midnight', async () => {
    const result = await readOpenCode(fixture(), source, now, () => false);
    const start = new Date(now).setHours(-1), end = new Date(now).setHours(25);
    const earlier = dayOf(new Date(start).setHours(-1));
    const reply = result.facts[0]!;
    result.facts = [earlier, dayOf(start), today, dayOf(end)].map(day => ({ ...reply, day }));
    const data = direct();
    poolOpenCode(data, result, source, [{ day: dayOf(end), turns: 1, counted: 0, runtime: 'opencode', start, end }]);
    expect(data.facts.map(f => f.day)).toEqual([earlier]);
  });
  it('leaves missing, paused, and incompatible databases alone', async () => {
    const file = fixture();
    expect((await readOpenCode(file, source, now, () => true)).status).toBe('unavailable');
    expect((await readOpenCode(file + '.missing', source, now, () => false)).status).toBe('missing');
    expect(fs.existsSync(file + '.missing')).toBe(false);
    fs.writeFileSync(file, 'not a database');
    expect((await readOpenCode(file, source, now, () => false)).status).toBe('unavailable');
  });
});

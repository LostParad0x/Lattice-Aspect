import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { dayOf } from '../../shared/usage-tokens.js';
import { AntigravityHistory } from '../platform/usage-antigravity.js';
import { nativeKey } from '../platform/usage-evidence.js';
import { poolHistory } from '../platform/usage-opencode.js';
import { TokenUsage } from '../platform/usage-tokens.js';
import { tmpDir } from './helpers.js';

const now = Date.now(), id = '11111111-1111-4222-8333-444455556666';
const row = { type: 'PLANNER_RESPONSE', step_index: 1, created_at: new Date(now).toISOString(), model: 'demo', input_tokens: 2,
  cache_read_tokens: 100, output_tokens: 4, content: 'private text' };
function fixture() {
  const root = tmpDir(), logs = path.join(root, 'brain', id, '.system_generated', 'logs'), file = path.join(logs, 'transcript.jsonl');
  fs.mkdirSync(logs, { recursive: true });
  fs.mkdirSync(path.join(root, 'conversations'));
  fs.writeFileSync(path.join(root, 'conversations', 'abcdef12.db'), JSON.stringify(row));
  fs.writeFileSync(file, [row, row, { ...row, type: 'USER_INPUT' }, { ...row, step_index: 2, input_tokens: -3 },
    { ...row, step_index: 3, created_at: '2001-01-01T00:00:00Z' }, { ...row, step_index: 4 }].map(r => JSON.stringify(r)).join('\n'));
  return { root, file };
}

describe('Antigravity transcript totals', () => {
  it('uses reported counts once, leaves missing conversations out and refreshes changed files', async () => {
    const { root, file } = fixture(), history = new AntigravityHistory();
    const data = await history.read([root, root], now, () => false);
    expect(data).toMatchObject({ status: 'partial', missing: 1, skipped: 1, facts: [{ total: 212, counted: 2, cacheRead: 200, model: 'demo' }] });
    expect(JSON.stringify(data)).not.toContain('private text');
    expect(JSON.stringify(data)).not.toContain(id);
    fs.appendFileSync(file, '\n' + JSON.stringify({ ...row, step_index: 5 }));
    expect((await history.read(root, now, () => false)).facts[0]?.total).toBe(318);
    expect((await history.read(root, now, () => true)).facts).toEqual([]);
  });

  it('never follows a linked folder or a hard-linked file', async () => {
    const { root, file } = fixture(), linked = tmpDir(), history = new AntigravityHistory();
    fs.symlinkSync(path.join(root, 'brain'), path.join(linked, 'brain'), 'junction');
    expect((await history.read(linked, now, () => false)).facts).toEqual([]);
    fs.linkSync(file, path.join(root, 'other'));
    expect((await history.read(root, now, () => false)).facts).toEqual([]);
  });

  it('leaves linked conversations and days of uncertain managed overlap to the managed counts', async () => {
    const { root } = fixture(), history = await new AntigravityHistory().read(root, now, () => false);
    const store = new TokenUsage(tmpDir());
    expect(store.analytics({ projects: [] }, undefined, history).facts[0]?.total).toBe(212);
    for (const native of [nativeKey('antigravity', id), undefined]) {
      const data = store.analytics();
      poolHistory(data, history, { projects: [] }, [{ day: dayOf(now), runtime: 'antigravity', end: now, native, turns: 1, counted: 1 }], 'antigravity');
      expect(data.facts).toEqual([]);
      expect(data.antigravityHistory?.skipped).toBe(3);
    }
  });
});

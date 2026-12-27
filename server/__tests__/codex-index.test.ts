import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers.js';
import { CODEX_MARKERS, threadId, writeCodexIndex } from './codex-fixture.js';
import { readCodexIndex } from '../agents/codex-index.js';
import { CODEX_APP_LINK_RE, codexAppLink, isAppLink } from '../../shared/app-links.js';

describe('Codex thread index', () => {
  it('lists interactive threads with only their id, title, archived flag and source', () => {
    const home = path.join(tmpDir('aos-codexidx-'), '.codex');
    writeCodexIndex(home, [
      { id: threadId(1), source: 'vscode', name: 'Named thread', title: 'Auto title', originator: 'Codex Desktop' },
      { id: threadId(2).toUpperCase(), source: 'vscode', title: 'Ship it with sk-ant-api03-abcdefghijklmnopqrstuvwxyz today' },
      { id: threadId(3), source: 'cli', title: 'Terminal thread', archived: 1 },
      { id: threadId(4), source: 'exec', title: 'Headless, started elsewhere' },
      { id: threadId(5), source: '{"subagent":{"other":"guardian"}}', title: 'Sub-agent', thread_source: 'subagent' },
      { id: '../../escape', source: 'vscode', title: 'Bad id' },
    ]);
    const map = readCodexIndex(home);
    expect([...map.keys()].sort()).toEqual([threadId(1), threadId(2), threadId(3)]);
    expect(map.get(threadId(1))).toEqual({ id: threadId(1), title: 'Named thread', archived: false, source: 'vscode' });
    expect(map.get(threadId(2))!.title).toBe('Ship it with [redacted api key] today');
    expect(map.get(threadId(3))).toMatchObject({ archived: true, source: 'cli' });
    for (const t of map.values()) for (const k of Object.keys(t)) expect(['id', 'title', 'archived', 'source']).toContain(k);
    const text = JSON.stringify([...map.values()]);
    for (const m of CODEX_MARKERS) expect(text).not.toContain(m);
  });

  it('reads the newest plain state database and refuses links', () => {
    const home = path.join(tmpDir('aos-codexidx-'), '.codex');
    writeCodexIndex(home, [{ id: threadId(4), source: 'vscode', title: 'Old schema' }], 'state_4.sqlite');
    writeCodexIndex(home, [{ id: threadId(5), source: 'vscode', title: 'Current schema' }], 'state_5.sqlite');
    const outside = tmpDir('aos-codexidx-out-');
    writeCodexIndex(outside, [{ id: threadId(9), source: 'vscode', title: 'Outside' }], 'state_9.sqlite');
    let linked = true;
    try {
      fs.symlinkSync(path.join(outside, 'state_9.sqlite'), path.join(home, 'state_9.sqlite'), 'file');
    } catch {
      linked = false; // file symlinks need privileges on some Windows setups
    }
    expect([...readCodexIndex(home).keys()]).toEqual([threadId(5)]);
    if (linked) expect(readCodexIndex(home).has(threadId(9))).toBe(false);
  });

  it('is empty when the index is missing or unreadable, and never writes to it', () => {
    const home = path.join(tmpDir('aos-codexidx-'), '.codex');
    expect(readCodexIndex(home).size).toBe(0);
    expect(readCodexIndex(undefined).size).toBe(0);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'state_5.sqlite'), 'not a database');
    expect(readCodexIndex(home).size).toBe(0);
    const other = path.join(tmpDir('aos-codexidx-'), '.codex');
    const file = writeCodexIndex(other, [{ id: threadId(1), source: 'vscode', title: 'One' }]);
    const before = fs.statSync(file);
    expect(readCodexIndex(other).size).toBe(1);
    const after = fs.statSync(file);
    expect([after.mtimeMs, after.size]).toEqual([before.mtimeMs, before.size]);
  });

  it('reads again when the database changes, and keeps the last good reading if it stops reading cleanly', () => {
    const home = path.join(tmpDir('aos-codexidx-'), '.codex');
    const file = writeCodexIndex(home, [{ id: threadId(1), source: 'vscode', title: 'First' }]);
    fs.utimesSync(file, 1_790_000_000, 1_790_000_000);
    expect(readCodexIndex(home).get(threadId(1))!.title).toBe('First');
    writeCodexIndex(home, [{ id: threadId(1), source: 'vscode', title: 'Renamed' }, { id: threadId(2), source: 'cli', title: 'Second' }]);
    expect([...readCodexIndex(home).values()].map((t) => t.title).sort()).toEqual(['Renamed', 'Second']);
    fs.writeFileSync(file, 'corrupted while the app rewrote it');
    expect([...readCodexIndex(home).values()].map((t) => t.title).sort()).toEqual(['Renamed', 'Second']);
  });

  it('builds Codex app links of exactly one shape', () => {
    expect(codexAppLink(threadId(1))).toBe(`codex://threads/${threadId(1)}`);
    for (const bad of ['../x', 'ABCDEF12-0000', 'thread 1', '0123456?x=1', '']) expect(codexAppLink(bad)).toBeUndefined();
    for (const bad of [`codex://threads/${threadId(1)}?prompt=hi`, `codex://settings/${threadId(1)}`, `codex://threads/new`, `https://threads/${threadId(1)}`]) expect(CODEX_APP_LINK_RE.test(bad)).toBe(false);
    expect(isAppLink(`codex://threads/${threadId(1)}`)).toBe(true);
    expect(isAppLink('claude://claude.ai/epitaxy/local_aaaaaaa1-1111-4111-8111-000000000001')).toBe(true);
    expect(isAppLink('codex://threads/new')).toBe(false);
  });
});

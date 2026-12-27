import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers.js';
import { APP_ACCOUNT, appOrgDir, appRecord, cliId, localId, SENSITIVE_MARKERS, writeAppRecord } from './app-fixture.js';
import { appSessionMap, readAppIndex, type AppConversation } from '../agents/app-index.js';
import { CLAUDE_APP_LINK_RE, claudeAppLink } from '../../shared/app-links.js';
import { CLAUDE_APP_PACKAGE, claudeAppIndexProblem, defaultClaudeAppDirs, inClaudeAppStorage } from '../agents/transcripts.js';

const ALLOWED = ['sessionId', 'cliSessionId', 'priorCliSessionIds', 'title', 'archived', 'lastActivityAt'];
const fresh = () => path.join(tmpDir('aos-appidx-'), 'claude-code-sessions');
const ids = (xs: AppConversation[]) => xs.map((c) => c.sessionId).sort();

describe('Claude app conversation index', () => {
  it('keeps only the six allowed fields and nothing sensitive', () => {
    const root = fresh();
    const org = appOrgDir(root);
    writeAppRecord(org, `${localId(1)}.json`, appRecord(1));
    writeAppRecord(org, `${localId(2)}.json`, appRecord(2, { isArchived: true, priorCliSessionIds: [cliId(20), cliId(21).toUpperCase(), cliId(20), cliId(2), '../../escape', 42] }));
    writeAppRecord(org, `${localId(3)}.json`, appRecord(3, { title: 'Deploy with sk-ant-api03-abcdefghijklmnopqrstuvwxyz\u0007 now', lastActivityAt: 'not a date' }));
    const out = readAppIndex(root).sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    expect(ids(out)).toEqual([localId(1), localId(2), localId(3)]);
    for (const c of out) for (const k of Object.keys(c)) expect(ALLOWED).toContain(k);
    expect(out[0]).toEqual({ sessionId: localId(1), cliSessionId: cliId(1), priorCliSessionIds: [], title: 'Conversation 1', archived: false, lastActivityAt: new Date(1_790_914_494_001).toISOString() });
    // earlier sessions: valid ids only, lower-cased, de-duplicated, never the current one
    expect(out[1]).toMatchObject({ archived: true, priorCliSessionIds: [cliId(20), cliId(21)] });
    expect(out[2]!.title).toBe('Deploy with [redacted api key] now');
    expect(out[2]!.lastActivityAt).toBeUndefined();
    const text = JSON.stringify(out);
    for (const m of SENSITIVE_MARKERS) expect(text).not.toContain(m);
  });

  it('skips deleted_ tombstones, other names, misplaced files and records that are malformed or do not name themselves', () => {
    const root = fresh();
    const org = appOrgDir(root);
    writeAppRecord(org, `${localId(1)}.json`, appRecord(1));
    writeAppRecord(org, `deleted_${localId(2).slice('local_'.length)}`, '1790914494000');
    writeAppRecord(org, `${localId(3)}.json`, '{"sessionId": "' + localId(3) + '", "cliSessionId": ');
    writeAppRecord(org, `${localId(4)}.json`, appRecord(4, { sessionId: localId(40) }));
    writeAppRecord(org, `${localId(5)}.json`, appRecord(5, { cliSessionId: '..\\..\\Windows\\System32' }));
    writeAppRecord(org, `${localId(6)}.json`, '[]');
    writeAppRecord(org, `${localId(7)}.json`, appRecord(7, { cliSessionId: undefined }));
    writeAppRecord(org, 'scheduled-tasks.json', { tasks: [] });
    writeAppRecord(org, `${localId(8).toUpperCase()}.json`, appRecord(8, { sessionId: localId(8).toUpperCase() }));
    writeAppRecord(path.join(root, APP_ACCOUNT), `${localId(9)}.json`, appRecord(9));
    const deep = path.join(org, 'nested');
    fs.mkdirSync(deep);
    writeAppRecord(deep, `${localId(10)}.json`, appRecord(10));
    const logged = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    try {
      expect(ids(readAppIndex(root))).toEqual([localId(1)]);
      // a parse error can quote the file, so nothing is logged
      for (const spy of logged) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of logged) spy.mockRestore();
    }
    expect(readAppIndex(path.join(root, 'missing'))).toEqual([]);
    expect(readAppIndex(path.join(org, `${localId(1)}.json`))).toEqual([]);
    expect(readAppIndex(undefined)).toEqual([]);
  });

  it('refuses folders and files that lead outside the index', () => {
    const root = fresh();
    const org = appOrgDir(root);
    writeAppRecord(org, `${localId(1)}.json`, appRecord(1));
    const outside = tmpDir('aos-appidx-out-');
    const outsideOrg = appOrgDir(outside);
    writeAppRecord(outsideOrg, `${localId(7)}.json`, appRecord(7));
    writeAppRecord(outsideOrg, `${localId(8)}.json`, appRecord(8));
    // a junction for an org folder, and one for an account folder (both need no privileges on Windows)
    fs.symlinkSync(outsideOrg, path.join(root, APP_ACCOUNT, 'linked-org'), 'junction');
    fs.symlinkSync(path.join(outside, APP_ACCOUNT), path.join(root, 'linked-account'), 'junction');
    let fileLink = true;
    try {
      fs.symlinkSync(path.join(outsideOrg, `${localId(8)}.json`), path.join(org, `${localId(8)}.json`), 'file');
    } catch {
      fileLink = false; // file symlinks need privileges on some Windows setups
    }
    const found = ids(readAppIndex(root));
    expect(found).toEqual([localId(1)]);
    if (fileLink) expect(found).not.toContain(localId(8));
  });

  it('reads a file again only when its size or modification time changes', () => {
    const root = fresh();
    const org = appOrgDir(root);
    const at = 1_790_000_000; // seconds; a whole value survives the round trip through utimes exactly
    const file = writeAppRecord(org, `${localId(1)}.json`, appRecord(1, { title: 'Alpha one' }));
    fs.utimesSync(file, at, at);
    expect(readAppIndex(root)[0]!.title).toBe('Alpha one');
    // same size and time: the cached reading stands
    writeAppRecord(org, `${localId(1)}.json`, appRecord(1, { title: 'Bravo two' }));
    fs.utimesSync(file, at, at);
    expect(readAppIndex(root)[0]!.title).toBe('Alpha one');
    fs.utimesSync(file, at + 5, at + 5);
    expect(readAppIndex(root)[0]!.title).toBe('Bravo two');
    // caught mid-write: the last good reading is kept until the file reads cleanly again
    writeAppRecord(org, `${localId(1)}.json`, '{"sessionId": "local_');
    expect(readAppIndex(root)[0]!.title).toBe('Bravo two');
    writeAppRecord(org, `${localId(1)}.json`, appRecord(1, { title: 'Charlie three' }));
    expect(readAppIndex(root)[0]!.title).toBe('Charlie three');
    fs.rmSync(file);
    expect(readAppIndex(root)).toEqual([]);
  });

  it('maps current and earlier Claude Code sessions to the conversation that holds them', () => {
    const conv = (n: number, cli: number, prior: number[], last: number): AppConversation => ({ sessionId: localId(n), cliSessionId: cliId(cli), priorCliSessionIds: prior.map(cliId), archived: false, lastActivityAt: new Date(last).toISOString() });
    const a = conv(1, 1, [9], 1000);
    const b = conv(2, 2, [1], 2000); // claims A's current session as an earlier one: the current claim wins
    const c = conv(3, 3, [9], 3000); // both A and C list session 9 as earlier: the more recent conversation wins
    const d = conv(4, 1, [], 500); // a second, older claim on session 1 as current
    const map = appSessionMap([a, b, c, d]);
    expect(map.get(cliId(1))).toEqual({ conversation: a, current: true });
    expect(map.get(cliId(2))).toEqual({ conversation: b, current: true });
    expect(map.get(cliId(9))).toEqual({ conversation: c, current: false });
    expect(map.has(cliId(5))).toBe(false);
  });

  it('builds app links of exactly one shape', () => {
    expect(claudeAppLink(localId(1))).toBe(`claude://claude.ai/epitaxy/${localId(1)}`);
    for (const bad of ['local_../x', 'local_ABCDEF12', 'session_1234', 'local_1 & calc', 'local_12?x=1', '']) expect(claudeAppLink(bad)).toBeUndefined();
    for (const bad of [`claude://claude.ai/epitaxy/${localId(1)}?x=1`, `claude://evil.example/epitaxy/${localId(1)}`, `https://claude.ai/epitaxy/${localId(1)}`, `claude://claude.ai/epitaxy/${localId(1)}/../x`]) expect(CLAUDE_APP_LINK_RE.test(bad)).toBe(false);
  });

  it("looks in the Windows app's package folder first, where Windows keeps what the packaged app writes", () => {
    const env = { APPDATA: 'C:\\Users\\someone\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\someone\\AppData\\Local' };
    expect(defaultClaudeAppDirs('win32', env)).toEqual([
      path.join(env.LOCALAPPDATA, 'Packages', CLAUDE_APP_PACKAGE, 'LocalCache', 'Roaming', 'Claude', 'claude-code-sessions'),
      path.join(env.APPDATA, 'Claude', 'claude-code-sessions'),
    ]);
    expect(defaultClaudeAppDirs('win32', { APPDATA: env.APPDATA })).toEqual([path.join(env.APPDATA, 'Claude', 'claude-code-sessions')]);
    expect(defaultClaudeAppDirs('win32', {})).toBeUndefined();
    expect(defaultClaudeAppDirs('linux', env)).toBeUndefined();
    // folders the packaged app keeps privately: anything under %APPDATA%\Claude, in any letter case, and nothing else
    expect(inClaudeAppStorage('C:\\Users\\someone\\AppData\\Roaming\\Claude\\scratch-workspaces\\a\\b', 'win32', env)).toBe(true);
    expect(inClaudeAppStorage('c:\\users\\SOMEONE\\appdata\\roaming\\claude\\scratch-workspaces\\x', 'win32', env)).toBe(true);
    for (const other of ['C:\\Users\\someone\\AppData\\Roaming\\Claude', 'C:\\Users\\someone\\AppData\\Roaming\\Claude-other\\x', 'C:\\Users\\someone\\AppData\\Roaming\\Claude\\..\\Code\\x', 'C:\\Dev\\Agentic-OS', 'D:\\Claude\\x', '']) expect(inClaudeAppStorage(other, 'win32', env)).toBe(false);
    expect(inClaudeAppStorage('C:\\Users\\someone\\AppData\\Roaming\\Claude\\x', 'darwin', env)).toBe(false);
  });
  it('finds the index in %LOCALAPPDATA%/Claude-Data/claude_<id>, where the app keeps it since 2026-11, first, and keeps the older roots', () => {
    const local = tmpDir('aos-claude-data-'), roaming = path.join(local, 'Roaming');
    const env = { LOCALAPPDATA: local, APPDATA: roaming };
    const found = path.join(local, 'Claude-Data', 'claude_pzs8sxrjxfjjc', 'claude-code-sessions');
    fs.mkdirSync(found, { recursive: true });
    // another package id is found too; a folder of another name, or one without an index, is not
    fs.mkdirSync(path.join(local, 'Claude-Data', 'claude_newid2', 'claude-code-sessions'), { recursive: true });
    fs.mkdirSync(path.join(local, 'Claude-Data', 'claude_noindex'), { recursive: true });
    fs.mkdirSync(path.join(local, 'Claude-Data', 'other', 'claude-code-sessions'), { recursive: true });
    expect(defaultClaudeAppDirs('win32', env)).toEqual([
      path.join(local, 'Claude-Data', 'claude_newid2', 'claude-code-sessions'),
      found,
      path.join(local, 'Packages', CLAUDE_APP_PACKAGE, 'LocalCache', 'Roaming', 'Claude', 'claude-code-sessions'),
      path.join(roaming, 'Claude', 'claude-code-sessions'),
    ]);
    const org = appOrgDir(found);
    writeAppRecord(org, `${localId(1)}.json`, appRecord(1));
    expect(ids(readAppIndex(found))).toEqual([localId(1)]);
    // its scratch folders count as the app's own storage, as %APPDATA%\Claude's did; the root itself does not
    expect(inClaudeAppStorage(path.join(local, 'Claude-Data', 'claude_pzs8sxrjxfjjc', 'scratch-workspaces', 'x'), 'win32', env)).toBe(true);
    for (const other of [path.join(local, 'Claude-Data', 'claude_pzs8sxrjxfjjc'), path.join(local, 'Claude-Data', 'other', 'x'), path.join(local, 'Claude-Data')]) expect(inClaudeAppStorage(other, 'win32', env)).toBe(false);
  });

  it('says when no folder of the index exists, so desktop conversations would read as plain sessions', () => {
    const local = tmpDir('aos-claude-none-');
    expect(claudeAppIndexProblem({ claudeApp: [path.join(local, 'missing')] }, 'win32')).toMatch(/conversation index was not found/);
    expect(claudeAppIndexProblem({ claudeApp: undefined }, 'win32')).toMatch(/no folder to look in/);
    expect(claudeAppIndexProblem({ claudeApp: [path.join(local, 'missing'), local] }, 'win32')).toBeUndefined();
    expect(claudeAppIndexProblem({ claudeApp: undefined }, 'linux')).toBeUndefined();
  });
});

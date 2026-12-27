// Caps (test/helpers.ts): no libp2p node, no HTTP server; this file binds nothing.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { runCli } from '../src/cli.js';
import { GrantStore, newSecret } from '../src/grants.js';
import { RecordStore } from '../src/records.js';
import { BACKUP_FORMAT, createBackup, ensureStateDir, loadOrCreateIdentity, restoreBackup, statePaths, writeHeartbeat } from '../src/state.js';
import { cleanup, tempDir } from './helpers.js';

afterEach(cleanup);

describe('state folder', () => {
  it('creates the identity key once, owner-only, and keeps it', { timeout: 10000 }, async () => {
    const dir = tempDir();
    ensureStateDir(dir);
    const first = await loadOrCreateIdentity(dir);
    const again = await loadOrCreateIdentity(dir);
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(peerIdFromPrivateKey(again.key).toString()).toBe(peerIdFromPrivateKey(first.key).toString());
    // Windows has no POSIX modes; the container and any Linux host do
    if (process.platform !== 'win32') expect(fs.statSync(statePaths(dir).identity).mode & 0o777).toBe(0o600);
  });

  it('refuses a state folder of a newer layout', { timeout: 5000 }, () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'VERSION'), '2\n');
    expect(() => ensureStateDir(dir)).toThrow(/layout version 2/);
  });

  it('backs up and restores identity, grants and records; refuses over a live service, an existing identity or a crafted path', { timeout: 10000 }, async () => {
    const src = tempDir(), secret = newSecret();
    ensureStateDir(src);
    const { key } = await loadOrCreateIdentity(src);
    const grants = new GrantStore({ stateDir: src, secret });
    const { token, grant } = grants.issue({ ttlSeconds: 3600, label: 'kept' });
    const revoked = grants.issue({ ttlSeconds: 3600 });
    grants.revoke(revoked.grant.id);
    const records = new RecordStore(statePaths(src).records);
    records.open();
    await records.put('h7Kq2vXnR4tY8bW1zLm9pA3s', grant.id, Buffer.from('opaque'), 600, { perWriter: 5, total: 10 });

    const backup = createBackup(src);
    expect(backup.format).toBe(BACKUP_FORMAT);
    const names = Object.keys(backup.files).sort();
    expect(names.filter((n) => !n.startsWith('records/'))).toEqual(['VERSION', 'grants/issued.json', 'grants/revoked.json', 'identity/relay.key']);
    expect(names.filter((n) => /^records\/[0-9a-f]{64}\.json$/.test(n))).toHaveLength(1);
    expect(JSON.stringify(backup)).not.toContain(secret);
    expect(Object.keys(createBackup(src, { records: false }).files).some((f) => f.startsWith('records/'))).toBe(false);

    const dst = tempDir();
    expect(restoreBackup(dst, backup).restored).toBe(5);
    expect(peerIdFromPrivateKey((await loadOrCreateIdentity(dst)).key).toString()).toBe(peerIdFromPrivateKey(key).toString());
    const restoredGrants = new GrantStore({ stateDir: dst, secret });
    expect(restoredGrants.verify(token).ok).toBe(true);
    expect(restoredGrants.verify(revoked.token)).toEqual({ ok: false, reason: 'revoked' });
    const restoredRecords = new RecordStore(statePaths(dst).records);
    restoredRecords.open();
    expect((await restoredRecords.get('h7Kq2vXnR4tY8bW1zLm9pA3s'))?.blob.toString()).toBe('opaque');

    expect(() => restoreBackup(dst, backup)).toThrow(/already holds a relay identity/);
    writeHeartbeat(dst, Date.now());
    expect(() => restoreBackup(dst, backup, { force: false })).toThrow(/appears to be running/);
    expect(restoreBackup(dst, backup, { force: true }).restored).toBe(5);
    expect(() => restoreBackup(tempDir(), { ...backup, files: { '../../escape.txt': 'eA==' } })).toThrow(/does not have/);
    expect(() => restoreBackup(tempDir(), { ...backup, files: { 'identity/../../x': 'eA==' } })).toThrow(/does not have/);
    expect(() => restoreBackup(tempDir(), { format: 'other' })).toThrow(/not a relay backup/);
  });

  it('runs backup and restore from the command line', { timeout: 10000 }, async () => {
    const src = tempDir(), dst = tempDir(), out: string[] = [], err: string[] = [];
    ensureStateDir(src);
    await loadOrCreateIdentity(src);
    const file = path.join(tempDir(), 'relay-backup.json');
    const io = (dir: string) => ({ out: (s: string) => out.push(s), err: (s: string) => err.push(s), env: { RELAY_STATE_DIR: dir } as NodeJS.ProcessEnv });
    expect(await runCli(['backup', file, '--no-records'], io(src))).toBe(0);
    expect(await runCli(['backup', file], io(src))).toBe(1);
    expect(err.join()).toMatch(/EEXIST|exists/);
    expect(await runCli(['restore', file], io(dst))).toBe(0);
    expect(fs.existsSync(statePaths(dst).identity)).toBe(true);
    expect(out.join('\n')).toMatch(/Restored 2 state files/);
    // through standard output and standard input, as the container procedure runs it
    out.length = 0;
    expect(await runCli(['backup', '-', '--no-records'], io(src))).toBe(0);
    const piped = out.join('\n');
    const third = tempDir();
    expect(await runCli(['restore', '-'], { ...io(third), stdin: async () => piped })).toBe(0);
    expect(fs.readFileSync(statePaths(third).identity)).toEqual(fs.readFileSync(statePaths(src).identity));
    expect(await runCli(['restore', '-'], { ...io(tempDir()), stdin: async () => 'not json' })).toBe(1);
  });
});

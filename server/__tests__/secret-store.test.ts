import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryProtector } from '../lib/dpapi.js';
import { SECRET_UNREADABLE, SecretStore } from '../lib/secret-store.js';
import { HermesKeyStore } from '../voice/hermes.js';
import { StandInProtector } from './fixtures/stand-in-protector.js';

/**
 * The secret store (2026-11-17, voice talk package A), with a stand-in for DPAPI only: the three states worked out by
 * decrypting, a file a reinstalled Windows cannot read, saving over it, a damaged file, a passing failure, the Hermes
 * key file written before the store, and nothing of a value in any state, error or log line.
 */
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); vi.restoreAllMocks(); });
function dataDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-secret-'));
  dirs.push(d);
  return d;
}
const VALUE = 'sk-standin-0123456789abcdef';
const opts = (protector: StandInProtector | MemoryProtector) => ({ file: 'voice/test-key.json', entropy: 'agentic-os-test-secret', label: 'The test key', protector });

describe('secret store: the three states', () => {
  it('none without a file; saved once a value is kept and decrypts; saved again for the same Windows user after a restart', async () => {
    const dir = dataDir();
    const store = new SecretStore(dir, opts(new StandInProtector('user-a')));
    expect(await store.ready()).toEqual({ state: 'none' });
    expect(await store.get()).toBeUndefined();
    expect(await store.save(`  ${VALUE}  `)).toEqual({ state: 'saved' });
    expect(store.state()).toBe('saved');
    expect(await store.get()).toBe(VALUE);
    const raw = fs.readFileSync(path.join(dir, 'voice', 'test-key.json'), 'utf8');
    expect(raw).not.toContain(VALUE);
    expect(JSON.parse(raw)).toMatchObject({ version: 1, protector: 'memory-test', cipher: expect.any(String), savedAt: expect.any(String) });
    const restarted = new StandInProtector('user-a');
    const again = new SecretStore(dir, opts(restarted));
    expect(await again.ready()).toEqual({ state: 'saved' });
    expect(restarted.calls.unprotect).toBe(1);
    expect(await again.get()).toBe(VALUE);
    expect(restarted.calls.unprotect).toBe(1);
  });

  it('a file another Windows user saved (a reinstall) is unreadable with one plain sentence, and a use fails at once without decrypting again', async () => {
    const dir = dataDir();
    await new SecretStore(dir, opts(new StandInProtector('user-a'))).save(VALUE);
    const reinstalled = new StandInProtector('user-b');
    const store = new SecretStore(dir, opts(reinstalled));
    expect(await store.ready()).toEqual({ state: 'unreadable', note: SECRET_UNREADABLE });
    expect(SECRET_UNREADABLE).toBe('It was saved before a Windows reinstall or under another Windows user, so enter it again.');
    await expect(store.get()).rejects.toMatchObject({ code: 'NOT_APPROVED', message: "The test key can't be read: it was saved before a Windows reinstall or under another Windows user, so enter it again." });
    expect(reinstalled.calls.unprotect).toBe(1);
  });

  it('saving over an unreadable file works and reads back', async () => {
    const dir = dataDir();
    await new SecretStore(dir, opts(new StandInProtector('user-a'))).save('sk-old-value-000000');
    const store = new SecretStore(dir, opts(new StandInProtector('user-b')));
    expect((await store.ready()).state).toBe('unreadable');
    expect(await store.save(VALUE)).toEqual({ state: 'saved' });
    expect(await store.get()).toBe(VALUE);
  });

  it('a damaged file is unreadable too, and clearing it leaves none', async () => {
    const dir = dataDir();
    fs.mkdirSync(path.join(dir, 'voice'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'voice', 'test-key.json'), '{ not json');
    const store = new SecretStore(dir, opts(new StandInProtector()));
    expect(await store.ready()).toEqual({ state: 'unreadable', note: 'Its file is damaged, so enter it again.' });
    await expect(store.get()).rejects.toMatchObject({ message: "The test key can't be read: its file is damaged, so enter it again." });
    store.clear();
    expect(store.view()).toEqual({ state: 'none' });
    expect(fs.existsSync(path.join(dir, 'voice', 'test-key.json'))).toBe(false);
    expect(await store.get()).toBeUndefined();
  });

  it('Windows not answering is not taken for an unreadable key: the next use tries again', async () => {
    const dir = dataDir();
    await new SecretStore(dir, opts(new StandInProtector('user-a'))).save(VALUE);
    const slow = new StandInProtector('user-a');
    slow.transient = 1;
    const store = new SecretStore(dir, opts(slow));
    const first = await store.ready();
    expect(first.state).toBe('unreadable');
    expect(first.note).toMatch(/did not answer in time.*Try again\./);
    expect(await store.get()).toBe(VALUE);
    expect(store.view()).toEqual({ state: 'saved' });
  });

  it('FIX1-9: while the start check is still decrypting, the state reads `checking` at once, then what the check found', async () => {
    const dir = dataDir();
    await new SecretStore(dir, opts(new StandInProtector('user-a'))).save(VALUE);
    const slow = new StandInProtector('user-a');
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const unprotect = slow.unprotect.bind(slow);
    slow.unprotect = async (cipher: string) => { await held; return unprotect(cipher); };
    const store = new SecretStore(dir, opts(slow));
    expect(store.state()).toBe('checking');
    expect(store.view()).toEqual({ state: 'checking' });
    release();
    expect(await store.ready()).toEqual({ state: 'saved' });
    expect(store.state()).toBe('saved');
  });

  it('a value the secret refuses is refused without quoting it', async () => {
    const store = new SecretStore(dataDir(), { ...opts(new StandInProtector()), validate: (v) => (v.length >= 40 ? undefined : 'That is too short to be a key.') });
    const err = await store.save(VALUE).catch((e: Error) => e);
    expect(err).toMatchObject({ code: 'BAD_REQUEST', message: 'That is too short to be a key.' });
    expect(store.state()).toBe('none');
  });

  it('keeps its file inside the data folder', () => {
    expect(() => new SecretStore(dataDir(), { file: '../outside.json', entropy: 'agentic-os-test-secret', protector: new StandInProtector() })).toThrow(/inside the data folder/);
    expect(() => new SecretStore(dataDir(), { file: path.resolve('outside.json'), entropy: 'agentic-os-test-secret', protector: new StandInProtector() })).toThrow(/inside the data folder/);
  });
});

describe('secret store: the Hermes key', () => {
  it('reads a key file written before the store, in its existing shape, unchanged', async () => {
    const dir = dataDir();
    const protector = new MemoryProtector();
    fs.mkdirSync(path.join(dir, 'voice'), { recursive: true });
    const file = path.join(dir, 'voice', 'hermes-key.json');
    const before = JSON.stringify({ version: 1, protector: 'memory-test', cipher: await protector.protect('test-hermes-key-1'), savedAt: '2026-11-02T12:00:00.000Z' });
    fs.writeFileSync(file, before);
    const store = new HermesKeyStore(dir, protector);
    expect(await store.ready()).toEqual({ state: 'saved' });
    expect(await store.get()).toBe('test-hermes-key-1');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    await expect(store.save('short')).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'That does not look like an api-server key.' });
  });

  it('nothing of a value reaches a log line, an error or a view, through every state', async () => {
    const out: string[] = [];
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { out.push(a.map(String).join(' ')); });
    const dir = dataDir();
    const errors: string[] = [];
    const keep = (e: unknown) => { errors.push(JSON.stringify({ message: (e as Error).message, ...(e as object) })); };
    const a = new HermesKeyStore(dir, new StandInProtector('user-a'));
    const views = [await a.ready(), await a.save(VALUE), a.view()];
    const b = new HermesKeyStore(dir, new StandInProtector('user-b'));
    views.push(await b.ready());
    await b.get().catch(keep);
    await b.save(`${VALUE} with a space`).catch(keep);
    const c = new HermesKeyStore(dir, new StandInProtector('user-c'));
    await c.get().catch(keep);
    expect(errors.length).toBeGreaterThanOrEqual(2);
    for (const text of [...out, ...errors, JSON.stringify(views)]) expect(text).not.toContain('standin-0123456789');
  });
});

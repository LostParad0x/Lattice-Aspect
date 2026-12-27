import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KEYS_FILE, KeyJournal } from '../keys.js';
import { ProjectRegistry } from '../registry.js';
import { Caps, LOOPBACK_LAN, TestEngine, declare, eventsPerCommand, makeDevice, makePerson, stopAll, testRoot, waitFor } from './harness.js';

/**
 * The engine binding's third fix pass (package 2D), the items about request keys, each failing before its fix:
 * - item 4: a keys.json that cannot be read is moved aside and kept, said as a `collab-error`, and keyed creates and joins
 *   are answered `in-doubt` until the projects have been read (project.list) or one key lifetime has passed;
 * - item 5: a submit's key used again after the key journal forgot it, with the same type and another payload, is
 *   `key-reused`, not the old command's answer with the new payload dropped.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 3: one engine in each engine test), no engine process, every
 * engine stopped in afterEach even on failure, each test limited by its timeout, only 127.0.0.1 listened on, nearby
 * discovery a stand-in that sends nothing.
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);

const TEN_MINUTES = 10 * 60_000;

/** A data folder whose keys.json holds `text` (a crash in the middle of a write by something else, a disk fault). */
function rootWithKeys(name: string, text: string): string {
  const root = testRoot(name);
  fs.mkdirSync(path.join(root, 'binding'), { recursive: true });
  fs.writeFileSync(path.join(root, KEYS_FILE), text);
  return root;
}

const asideOf = (root: string) => fs.readdirSync(path.join(root, 'binding')).filter((f) => f.startsWith('keys.json.unreadable-'));

describe('the key journal\'s file (item 4, units)', () => {
  it('reads an absent file as empty, and moves one it cannot read aside, keeping it', { timeout: 10_000 }, () => {
    const o = { max: 10, ttlMs: TEN_MINUTES, now: () => 1_000 };
    const absent = testRoot('keys-absent');
    const empty = new KeyJournal(absent, o);
    expect(empty.unreadable).toBeNull();
    expect(empty.get('a-key-0001')).toBeUndefined();

    for (const [name, text] of [['garbled', '{"version":1,"keys":[{"key"'], ['other', '{"version":2,"keys":[]}'], ['list', '[1,2,3]']] as const) {
      const root = rootWithKeys(`keys-${name}`, text);
      const j = new KeyJournal(root, o);
      expect(j.unreadable).toMatchObject({ at: 1_000, movedTo: expect.stringContaining('keys.json.unreadable-1000') });
      // kept as it was, never deleted; keys.json itself is gone until the journal writes a new one
      expect(fs.readFileSync(j.unreadable!.movedTo!, 'utf8')).toBe(text);
      expect(fs.existsSync(path.join(root, KEYS_FILE))).toBe(false);
      j.begin('a-key-0001', 'project.create', 'a'.repeat(64));
      expect(JSON.parse(fs.readFileSync(path.join(root, KEYS_FILE), 'utf8'))).toMatchObject({ version: 1, keys: [{ key: 'a-key-0001', state: 'started' }] });
      expect(asideOf(root)).toHaveLength(1);
    }

    // a readable file is read as before, and a later start finds nothing wrong
    const root = rootWithKeys('keys-good', '');
    fs.rmSync(path.join(root, KEYS_FILE));
    new KeyJournal(root, o).begin('a-key-0002', 'project.join', 'b'.repeat(64));
    const again = new KeyJournal(root, o);
    expect(again.unreadable).toBeNull();
    expect(again.get('a-key-0002')).toMatchObject({ op: 'project.join', state: 'started' });
  });
});

describe('an unreadable keys.json at start (item 4)', () => {
  it('is said, kept, and holds keyed creates and joins in-doubt until the projects are read', { timeout: 60_000 }, async () => {
    const root = rootWithKeys('keys-doubt', '{"version":1,"keys":[{"key":"create-key-0001","op":"project.cr');
    const e = await TestEngine.start('engine', root, caps);
    await waitFor(() => e.events.some((ev) => ev.event === 'collab-error' && ev.code === 'keys-unreadable'), 5_000, 'the unreadable record said');
    expect(asideOf(root)).toHaveLength(1);
    await e.ok('net.configure', LOOPBACK_LAN);
    await e.provide(await makeDevice(makePerson('Owner')));

    // before the fix the file read as empty and this create ran (a second project, if the first had done its work)
    expect(await e.request('project.create', { name: 'Maybe made', requestKey: 'create-key-0001' })).toMatchObject({ ok: false, code: 'in-doubt' });
    expect(await e.request('project.join', { text: 'anything at all', requestKey: 'join-key-00001' })).toMatchObject({ ok: false, code: 'in-doubt' });
    expect(new ProjectRegistry(root).list()).toEqual([]);
    // not held: an op with no key (no retry to mistake it for), and a submit (its command id comes from its key)
    const plain = await e.ok('project.create', { name: 'No key' });
    expect(await e.request('project.submit', { ...declare(plain.projectId, 'Keyed.md'), requestKey: 'submit-key-0001' })).toMatchObject({ ok: true, durability: 'accepted' });

    // the service reads what exists; then the same key runs, once
    expect((await e.ok('project.list', {})).projects.map((p) => p.projectId)).toEqual([plain.projectId]);
    const made = await e.ok('project.create', { name: 'Maybe made', requestKey: 'create-key-0001' });
    expect(await e.ok('project.create', { name: 'Maybe made', requestKey: 'create-key-0001' })).toEqual(made);
    expect(new ProjectRegistry(root).list()).toHaveLength(2);
    expect(asideOf(root)).toHaveLength(1);
  });

  it('holds them for one key lifetime at most', { timeout: 60_000 }, async () => {
    let shift = 0;
    const root = rootWithKeys('keys-ttl', 'garbage');
    const e = await TestEngine.start('engine', root, caps, { now: () => Date.now() + shift });
    await e.ok('net.configure', LOOPBACK_LAN);
    await e.provide(await makeDevice(makePerson('Owner')));
    expect(await e.request('project.create', { name: 'Later', requestKey: 'create-key-0002' })).toMatchObject({ ok: false, code: 'in-doubt' });
    shift = TEN_MINUTES + 1_000;
    expect(await e.request('project.create', { name: 'Later', requestKey: 'create-key-0002' })).toMatchObject({ ok: true });
  });
});

describe('a submit\'s key used again after the journal forgot it (item 5)', () => {
  it('answers key-reused for another payload, and the first answer for the same one', { timeout: 60_000 }, async () => {
    let shift = 0;
    const e = await TestEngine.start('engine', testRoot('key-reuse'), caps, { now: () => Date.now() + shift });
    await e.ok('net.configure', LOOPBACK_LAN);
    await e.provide(await makeDevice(makePerson('Owner')));
    const { projectId } = await e.ok('project.create', { name: 'Keys' });
    const first = { ...declare(projectId, 'First.md'), requestKey: 'submit-key-0002' };
    const answered = await e.ok('project.submit', first);

    // past the journal's ten minutes: the derived command id still finds the command in the log
    shift = TEN_MINUTES + 60_000;
    const other = { ...declare(projectId, 'Other.md'), requestKey: 'submit-key-0002' };
    // before the fix: the first command's answer, and Other.md silently never made
    expect(await e.request('project.submit', other)).toMatchObject({ ok: false, code: 'key-reused' });
    expect(Object.values(e.host_(projectId).state.resources).map((r) => r.name)).toEqual(['First.md']);
    // the same request again is still its first answer, and makes nothing new
    expect(await e.ok('project.submit', first)).toEqual(answered);
    expect(eventsPerCommand(e.host_(projectId)).get(answered.commandKey)).toBe(1);
    // the same payload with another expected revision is another request too
    expect(await e.request('project.submit', { ...first, expectedRevision: 3 })).toMatchObject({ ok: false, code: 'key-reused' });
  });
});

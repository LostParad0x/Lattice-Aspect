import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { COLLAB_BINDING_CODES, COLLAB_BINDING_CODES_2 } from '../../../../shared/collab/ipc.js';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { FAULT_CODES, describeError, describeFault } from '../../engine/fatal.js';
import { projectPaths } from '../../store/paths.js';
import { KEYS_FILE, bodyHash } from '../keys.js';
import { ProjectRegistry } from '../registry.js';
import type { Fetch } from '../rendezvous.js';
import { Caps, LOOPBACK_LAN, TestEngine, declare, eventsPerCommand, everything, makeDevice, makePerson, statesHeard, stopAll, testRoot, waitFor } from './harness.js';

/**
 * Package 2D's second fix pass, items 2 to 10 (item 1 is restart-states.test.ts), each with a test that failed before it:
 * - idempotency keys are kept with their op and body, durably: another body is `key-reused`, a retry after a restart gets
 *   the first answer, a submit's command is found by the id its key names, and work begun and never recorded finished is
 *   `in-doubt`, never run twice (item 2);
 * - forgetting records its intent first, finishes after a crash or a held folder, never reopens or remakes the folder,
 *   and counts the person's other devices (item 3);
 * - a host's own commands survive a restart, and closed and ended projects still answer project.commands (item 4);
 * - no error text reaches the fault line or the binding's own log lines (item 5);
 * - a deadline is read from the clock as well as the abort (item 6); an ended replica is not opened (item 7, also in
 *   restart-states.test.ts); a record is deleted where it was published, and a republish never lands after a close
 *   (item 8); a join checks its deadline after its awaits, and a host that cannot restart is closed whole (item 9).
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 5: the first test's engine before and after its restart, and
 * the second test's host, member and the host person's second device), no engine process, every engine stopped in
 * afterEach even on failure, each test limited by its timeout, only 127.0.0.1 listened on, nearby discovery a stand-in,
 * the relay service a stand-in `fetch`.
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);

const sleep = (ms: number, signal?: AbortSignal | null) => new Promise<void>((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
});
const answer = (status: number, body: unknown) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
type Internal = Record<string, unknown> & { runtimes: Map<string, unknown>; held: unknown };

/** keys.json as a crash would leave it: the given records written over what is there. */
function writeKeys(root: string, edit: (keys: Array<Record<string, unknown>>) => Array<Record<string, unknown>>): void {
  const file = path.join(root, KEYS_FILE);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { version: 1; keys: Array<Record<string, unknown>> };
  fs.writeFileSync(file, JSON.stringify({ version: 1, keys: edit(raw.keys) }));
}

describe('idempotency keys, a host\'s commands, deadlines and records (items 2, 4, 6, 8, 9)', () => {
  it('refuses a reused key, survives a restart without doing anything twice, and keeps every record where it belongs', { timeout: 90_000 }, async () => {
    // the relay service's stand-in: PUT stores (later ones slow when asked), DELETE removes; every call kept with its grant
    const stored = new Set<string>(), calls: Array<{ method: string; handle: string; grant: string | null; base: string }> = [];
    const slow = { put: 0 };
    const service: Fetch = async (url, init) => {
      const u = new URL(String(url)), handle = u.pathname.split('/').pop()!;
      const grant = (init?.headers as Record<string, string> | undefined)?.authorization ?? null;
      calls.push({ method: init?.method ?? 'GET', handle, grant, base: u.origin });
      if (init?.method === 'PUT') { if (slow.put) await sleep(slow.put, init.signal); stored.add(handle); return answer(201, { expiresAt: new Date(Date.now() + 30_000).toISOString() }); }
      if (init?.method === 'DELETE') { stored.delete(handle); return answer(204, null); }
      return answer(404, { error: 'not-found' });
    };
    const root = testRoot('keys');
    const owner = makePerson('Owner'), device = await makeDevice(owner);
    let e = await TestEngine.start('engine', root, caps, { fetch: service });
    await e.ok('net.configure', LOOPBACK_LAN);
    await e.provide(device);

    // item 2: one key, one op, one body
    const { projectId } = await e.ok('project.create', { name: 'Keyed', requestKey: 'create-key-0001' });
    expect(await e.request('project.create', { name: 'Another name', requestKey: 'create-key-0001' })).toMatchObject({ ok: false, code: 'key-reused' });
    expect(await e.ok('project.create', { name: 'Keyed', requestKey: 'create-key-0001' })).toMatchObject({ projectId });
    const body = { ...declare(projectId, 'First.md'), requestKey: 'submit-key-0001' };
    const first = await e.ok('project.submit', body);
    // the same key with another body: refused, and that second document is never made
    expect(await e.request('project.submit', { ...declare(projectId, 'Second.md'), requestKey: 'submit-key-0001' })).toMatchObject({ ok: false, code: 'key-reused' });
    expect(await e.request('project.create', { name: 'Keyed', requestKey: 'submit-key-0001' })).toMatchObject({ ok: false, code: 'key-reused' });
    const names = () => Object.values(e.host_(projectId).state.resources).map((r) => (r as { name?: string }).name);
    expect(names()).toEqual(['First.md']);
    for (let i = 0; i < 3; i++) await e.ok('project.submit', declare(projectId, `n${i}.md`));
    const invited = await e.ok('project.invite', { projectId, role: 'viewer', internet: false, requestKey: 'invite-key-0001' });
    // the four the person submitted (an invitation is made by the host itself, not listed here)
    const before = (await e.ok('project.commands', { projectId })).commands.map((c) => c.commandKey);
    expect(before).toHaveLength(4);
    expect(before[0]).toBe(first.commandKey);

    // a crash after the submit's work and before its finish was written; and one in the middle of a create; and a submit
    // begun and never done (its command never made)
    await e.stop();
    const crashedSubmit = { ...declare(projectId, 'Begun.md'), requestKey: 'submit-key-0002' };
    writeKeys(root, (keys) => [
      ...keys.map((k) => (k.key === 'submit-key-0001' ? { ...k, state: 'started', result: null } : k)),
      { key: 'create-key-crash', op: 'project.create', hash: bodyHash('project.create', { name: 'Crashed', requestKey: 'create-key-crash' }), state: 'started', at: Date.now(), result: null, ref: null },
      { key: 'submit-key-0002', op: 'project.submit', hash: bodyHash('project.submit', crashedSubmit), state: 'started', at: Date.now(), result: null, ref: null },
    ]);
    e = await TestEngine.start('engine again', root, caps, { fetch: service });
    await e.ok('net.configure', LOOPBACK_LAN);
    await e.provide(device);
    // a second project keeps the node and the identity while the first is closed and opened again below
    await e.ok('project.create', { name: 'Keeps the node' });
    // item 4: the host's own commands survived the restart, each read from the log
    const after = (await e.ok('project.commands', { projectId })).commands;
    expect(after.map((c) => c.commandKey)).toEqual(before);
    expect(after.every((c) => c.durability === 'accepted')).toBe(true);
    // the retry finds its command by the id its key names: the same answer, and still one event for it
    expect(await e.ok('project.submit', body)).toMatchObject({ commandKey: first.commandKey, durability: 'accepted' });
    expect(eventsPerCommand(e.host_(projectId)).get(first.commandKey)).toBe(1);
    expect(names().filter((n) => n === 'First.md')).toHaveLength(1);
    // the key survived the restart: another body is still refused
    expect(await e.request('project.submit', { ...declare(projectId, 'Third.md'), requestKey: 'submit-key-0001' })).toMatchObject({ ok: false, code: 'key-reused' });
    // a create begun and never finished is in doubt: not run again
    const projectsBefore = (await e.ok('project.list', {})).projects.length;
    expect(await e.request('project.create', { name: 'Crashed', requestKey: 'create-key-crash' })).toMatchObject({ ok: false, code: 'in-doubt' });
    expect((await e.ok('project.list', {})).projects).toHaveLength(projectsBefore);
    // a submit begun whose command was never made runs now, once
    const begun = await e.ok('project.submit', crashedSubmit);
    expect(await e.ok('project.submit', crashedSubmit)).toMatchObject({ commandKey: begun.commandKey });
    expect(names().filter((n) => n === 'Begun.md')).toHaveLength(1);
    // an invitation's text was never kept: asked again after the restart it is `already-shown` with its id, and left as it
    // is (third fix pass, item 7, superseding this pass's in-doubt and cancel)
    const shown = await e.request('project.invite', { projectId, role: 'viewer', internet: false, requestKey: 'invite-key-0001' });
    expect(shown).toEqual({ ok: false, code: 'already-shown', message: expect.any(String), invitationId: invited.invitationId });
    expect(e.host_(projectId).state.invitations[invited.invitationId]?.status).toBe('open');
    expect(fs.readFileSync(path.join(root, KEYS_FILE), 'utf8').includes(invited.text.slice(5, 60))).toBe(false);

    // item 9: a join whose store takes past its deadline writes nothing
    const internal = e.internals as unknown as Internal;
    const openStore = (internal.openStore as (id: string) => Promise<unknown>).bind(internal);
    internal.openStore = async (id: string) => { await sleep(700); return openStore(id); };
    const elsewhere = `sp_${'5'.repeat(32)}` as SharedProjectId;
    const late = await e.request('project.join', { projectId: elsewhere, host: { peerId: `12D3KooW${'A'.repeat(44)}` as never, addrs: ['/ip4/127.0.0.1/tcp/9'] } }, 300).then((r) => r, (err: { code?: string }) => err.code);
    expect(late).toBe('DEADLINE');
    await sleep(900);
    delete internal.openStore;
    expect(new ProjectRegistry(root).get(elsewhere)).toBeUndefined();

    // item 6: queued work whose deadline passed while the event loop was busy (its abort timer not yet run) never starts
    const exclusive = (internal.exclusive as (call: unknown, fn: () => Promise<string>) => Promise<string>).bind(internal);
    await expect(exclusive({ signal: new AbortController().signal, deadline: Date.now() - 1 }, async () => 'ran')).rejects.toMatchObject({ code: 'failed' });
    expect(() => (internal.alive as (call: unknown) => void).call(internal, { signal: new AbortController().signal, deadline: Date.now() - 1 })).toThrow();

    // item 8: a record is deleted where it was published and with the grant it went out under, after the settings went
    await e.ok('net.configure', { ...LOOPBACK_LAN, rendezvous: 'http://127.0.0.1:9/', grant: 'stand-in-grant-0001' });
    const internet = await e.ok('project.invite', { projectId, role: 'viewer', internet: true });
    await waitFor(() => stored.size === 1, 5_000, 'the record published');
    await e.ok('net.configure', LOOPBACK_LAN);
    expect(await e.ok('project.invite.cancel', { projectId, invitationId: internet.invitationId })).toMatchObject({ cancelled: true });
    expect([...stored]).toEqual([]);
    expect(calls.filter((c) => c.method === 'DELETE').at(-1)).toMatchObject({ base: 'http://127.0.0.1:9' });
    // and a republish (its record's time runs short) never lands after a close deleted the record
    await e.ok('net.configure', { ...LOOPBACK_LAN, rendezvous: 'http://127.0.0.1:9/', grant: 'stand-in-grant-0001' });
    await e.ok('project.invite', { projectId, role: 'viewer', internet: true });
    slow.put = 800;
    const puts = () => calls.filter((c) => c.method === 'PUT').length;
    const putsBefore = puts();
    await waitFor(() => puts() > putsBefore, 5_000, 'a republish going out');
    expect(await e.ok('project.close', { projectId })).toMatchObject({ closed: true });
    await sleep(1_200);
    expect([...stored]).toEqual([]);
    slow.put = 0;

    // item 4: a closed project still answers its commands, from its store
    const closedCommands = (await e.ok('project.commands', { projectId })).commands.map((c) => c.commandKey);
    expect(closedCommands.slice(0, 4)).toEqual(before);
    expect(closedCommands).toContain(begun.commandKey);

    // item 9: a host that cannot be made again is closed whole, never left holding the node
    await e.ok('project.open', { projectId });
    const rt = internal.runtimes.get(projectId);
    internal.makeHost = () => { throw new Error('cannot open'); };
    expect((internal.restartHost as (rt: unknown, held: unknown) => boolean).call(internal, rt, internal.held)).toBe(false);
    delete internal.makeHost;
    await waitFor(() => !internal.runtimes.has(projectId), 5_000, 'the host closed');
    expect((await e.ok('project.list', {})).projects.find((p) => p.projectId === projectId)).toMatchObject({ open: false });
    expect(e.events.some((x) => x.event === 'collab-error' && x.code === 'restart-failed' && x.projectId === projectId)).toBe(true);
  });
});

describe('forgetting a copy (item 3), and an ended replica\'s commands (item 4)', () => {
  it('records the intent, finishes after a held folder or a crash, never remakes the folder, and names stranded devices', { timeout: 90_000 }, async () => {
    const owner = makePerson('Owner'), guest = makePerson('Guest');
    const ownerDev = await makeDevice(owner), ownerDev2 = await makeDevice(owner), guestDev = await makeDevice(guest);
    const rootM = testRoot('forget-member');
    const held = { on: true };
    const h = await TestEngine.start('host', testRoot('forget-host'), caps);
    let m = await TestEngine.start('member', rootM, caps, { removeFolder: async (dir) => { if (held.on) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); fs.rmSync(dir, { recursive: true, force: true }); } });
    const d = await TestEngine.start('owner second device', testRoot('forget-device'), caps);
    for (const x of [h, m, d]) await x.ok('net.configure', LOOPBACK_LAN);
    await h.provide(ownerDev);
    await m.provide(guestDev);
    await d.provide(ownerDev2);
    const { projectId } = await h.ok('project.create', { name: 'Shared' });
    const { projectId: alone } = await h.ok('project.create', { name: 'Mine on two devices' });
    const inv = await h.ok('project.invite', { projectId, role: 'contributor', internet: false });
    await m.ok('project.join', { text: inv.text });
    await waitFor(() => m.internals.runtimes.get(projectId)?.replica?.state === 'connected', 20_000, 'member joined');
    const sent: string[] = [];
    for (let i = 0; i < 2; i++) sent.push((await m.ok('project.submit', declare(projectId, `m${i}.md`))).commandKey);
    await waitFor(() => sent.every((k) => m.internals.runtimes.get(projectId)?.replica?.commands.find((x) => x.key === k)?.durability === 'accepted'), 15_000, 'accepted');

    // the owner's second device holds the other project through this host (an invitation is open, as the gate requires)
    await h.ok('project.invite', { projectId: alone, role: 'viewer', internet: false });
    const hAddr = (await h.ok('net.status', {})).listen.find((l) => l.startsWith('/ip4/127.0.0.1/tcp/'))!;
    await d.ok('project.join', { projectId: alone, host: { peerId: ownerDev.device.deviceId, addrs: [hAddr.includes('/p2p/') ? hAddr : `${hAddr}/p2p/${ownerDev.device.deviceId}`] } });
    await waitFor(() => d.internals.runtimes.get(alone)?.replica?.state === 'connected', 20_000, 'second device connected');
    // counted by device: forgetting it here would strand that device, so it is refused, naming it, until confirmed
    const refused = await h.request('project.forget', { projectId: alone, confirm: alone }) as { ok: boolean; code: string; devices?: string[] };
    expect(refused).toMatchObject({ ok: false, code: 'devices-stranded', devices: [ownerDev2.device.deviceId] });
    expect(fs.existsSync(projectPaths(h.root, alone).dir)).toBe(true);
    expect(await h.ok('project.forget', { projectId: alone, confirm: alone, strand: [ownerDev2.device.deviceId] })).toEqual({ ok: true, forgotten: true });
    expect(fs.existsSync(projectPaths(h.root, alone).dir)).toBe(false);

    // item 4: the member's access is removed; its project ends, and its commands are still read, from its store
    await h.ok('project.submit', { projectId, type: 'member.remove', payload: { personId: guest.key.personId } });
    await waitFor(() => statesHeard(m, projectId).includes('access-removed'), 15_000, 'access removed');
    await waitFor(() => !m.internals.runtimes.has(projectId), 10_000, 'the ended project closed');
    const kept = (await m.ok('project.commands', { projectId })).commands.map((c) => c.commandKey);
    expect(kept.filter((k) => sent.includes(k))).toEqual(sent);

    // the member forgets it while Windows holds a file in its folder: closed, marked, not listed, not opened, the folder
    // still there (never recreated by a read), and nothing listens for it
    expect(await m.ok('project.forget', { projectId, confirm: projectId })).toEqual({ ok: true, forgotten: false });
    expect(new ProjectRegistry(rootM).get(projectId)).toMatchObject({ forgetting: true, active: false });
    expect((await m.ok('project.list', {})).projects).toEqual([]);
    expect(await m.request('project.open', { projectId })).toMatchObject({ ok: false, code: 'not-found' });
    expect(await m.request('project.commands', { projectId })).toMatchObject({ ok: false, code: 'not-found' });
    expect(await m.ok('net.status', {})).toMatchObject({ mode: 'off', listen: [] });
    // and a crash after the folder went but before the entry did: the entry alone is left
    const gone = `sp_${'6'.repeat(32)}`;
    new ProjectRegistry(rootM).put({ projectId: gone, role: 'replica', active: false, ended: null, forgetting: true });
    // the engine stops (a crash would leave the same files); the next start finishes both, remaking no folder
    await m.stop();
    held.on = false;
    m = await TestEngine.start('member again', rootM, caps);
    await waitFor(() => new ProjectRegistry(rootM).list().length === 0, 10_000, 'both forgets finished at start');
    expect(fs.existsSync(projectPaths(rootM, projectId).dir)).toBe(false);
    expect(fs.existsSync(projectPaths(rootM, gone).dir)).toBe(false);
    expect(m.events.some((x) => x.event === 'identity-needed')).toBe(false);
  });
});

describe('what an error may say (item 5)', () => {
  it('writes the class, a code from the fixed list and frame names, never the message, a chosen name or a chosen code', async () => {
    const hexKey = Array.from({ length: 32 }, (_, i) => ((i * 37 + 17) & 0xff).toString(16).padStart(2, '0')).join(':');
    const buffer = `<Buffer ${Array.from({ length: 32 }, (_, i) => ((i * 53 + 11) & 0xff).toString(16).padStart(2, '0')).join(' ')}>`;
    const longName = 'Q'.repeat(20) + 'aB3dE5fG7hJ9kL1mN2oP';
    const errors: unknown[] = [
      new Error(`the key ${hexKey} could not be read`),
      new TypeError(`unexpected ${buffer} in the frame`),
      Object.assign(new Error('fine words'), { name: longName, code: longName }),
      Object.assign(new Error('closed'), { name: 'CollabStoreError', code: 'unknown-store' }),
      // a message written to look like a frame, carrying key material where a function name would go
      new Error(`boom\n    at ${'K'.repeat(40)} (${'Z'.repeat(30)}.ts:1:1)`),
      { message: `plain object ${hexKey}`, name: longName },
      `a string ${hexKey}`,
    ];
    for (const error of errors) {
      const { line, message } = describeFault('unhandled-rejection', error);
      const all = `${line}\n${message}\n${describeError(error)}`;
      for (const secret of [hexKey, hexKey.replace(/:/g, ''), buffer, buffer.slice(8, 40), longName, 'K'.repeat(24), 'Z'.repeat(24), 'could not be read', 'fine words', 'plain object', 'a string']) {
        expect([String((error as Error)?.message ?? error).slice(0, 20), all.includes(secret)]).toEqual([String((error as Error)?.message ?? error).slice(0, 20), false]);
      }
      expect(line.length).toBeLessThanOrEqual(260);
      expect(line).toMatch(/^\[collab-engine\] fatal unhandled-rejection: [A-Za-z0-9_]+(, [A-Za-z0-9-]+)?( at .*)?$/);
    }
    expect(describeFault('uncaught-exception', errors[3]).line).toMatch(/^\[collab-engine\] fatal uncaught-exception: CollabStoreError, unknown-store at /);
    expect(describeError(errors[1])).toMatch(/^TypeError at ([A-Za-z0-9_$.<>]+ \()?fix2\.test\.ts/);
    // every code the binding answers is in the fixed list
    for (const c of [...COLLAB_BINDING_CODES, ...COLLAB_BINDING_CODES_2]) expect([c, FAULT_CODES.has(c)]).toEqual([c, true]);

    // the binding's own log line for an op that failed holds no error text either
    const lines: string[] = [];
    const e = await TestEngine.start('quiet', testRoot('say'), caps, { log: (l) => lines.push(l) });
    (e.internals as unknown as Internal).list = () => { throw new Error(`listing failed near ${hexKey}`); };
    expect(await e.request('project.list', {})).toMatchObject({ ok: false, code: 'failed', message: 'The engine could not do that.' });
    expect(lines.some((l) => l.startsWith('[collab-binding] An op failed: Error'))).toBe(true);
    expect(everything(e).includes(hexKey)).toBe(false);
    expect(lines.join('\n').includes('listing failed')).toBe(false);
  });
});

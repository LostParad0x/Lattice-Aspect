import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { call, ownerAct, pageCookieOf, testApp } from '../../../__tests__/helpers.js';
import { StandInProtector } from '../../../__tests__/fixtures/stand-in-protector.js';
import { createRemoteApp } from '../../../app.js';
import { ModuleRegistry } from '../../../modules/registry.js';
import { moduleOffText } from '../../../../shared/modules.js';
import { createDeviceKey, cryptoRandom } from '../../core/identity.js';
import { collaborationModule } from '../../module.js';
import { CollabService } from '../../service.js';
import { deviceCode } from '../codes.js';
import { IDENTITY_DOOR_ALLOWED } from '../routes.js';
import { keyFile, readIdentityRecord } from '../record.js';

/**
 * The identity routes (Shared projects package 1D) on a disposable app: the approval token and the route's own Origin
 * check on every change (read from the module's own route list, so a new route without them fails here), the body limit,
 * the module switched off, A01 (turning the module on changes nothing until an identity is set up), the backup round trip
 * through the routes, nothing private in any answer of any route or in any log line (the 500 path included), and what the
 * remote door may do. DPAPI is a stand-in (server/__tests__/fixtures); nothing reaches the network, and the real app and
 * its data are never touched.
 */
const CHEAP = { logN: 14, r: 8, p: 1 };
const PASS = 'a passphrase long enough for the test';
const HOST = 'pc.example.ts.net', LOGIN = 'owner@example.com', DOOR_ORIGIN = `https://${HOST}`;
const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const AVATAR = 'a0123456789abcdef';

afterEach(() => { vi.restoreAllMocks(); });

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p).replace(/\\/g, '/')] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

/** A disposable app with the collaboration module on and its identity service on a stand-in for DPAPI. */
function fixture(user = 'user-a') {
  const h = testApp();
  const logs: string[] = [];
  const useService = (who: string | StandInProtector) => { h.ctx.collab = new CollabService({ dataDir: h.config.dataDir, identity: { protector: typeof who === 'string' ? new StandInProtector(who) : who, backupCost: CHEAP, log: (l) => logs.push(l) } }); };
  useService(user);
  const act = (method: string, url: string, body?: unknown) => call(h.app, method, url, body, ownerAct(h.ctx));
  return { ...h, logs, useService, act };
}

const identityRoutes = (ctx: Parameters<ModuleRegistry['owned']>[1]) => new ModuleRegistry({ collaboration: true }, [collaborationModule]).owned(collaborationModule, ctx).filter((r) => r.path.startsWith('/collab/identity'));

/** The raw backup download, as the page fetches it. */
async function download(f: ReturnType<typeof fixture>, passphrase: string) {
  const res = await f.app.request('http://127.0.0.1:4871/api/collab/identity/backup', { method: 'POST', headers: { 'content-type': 'application/json', cookie: pageCookieOf(f.ctx), ...ownerAct(f.ctx) }, body: JSON.stringify({ passphrase }) });
  return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) };
}

/** Every key kept under a data folder (live and retired), opened with each stand-in user that may have written it. */
async function keptKeys(dataDir: string, users: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const dir of [path.join(dataDir, 'collab', 'identity'), path.join(dataDir, 'collab', 'identity', 'retired')]) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir).filter((n) => /-key\.\d+\.json$/.test(n))) {
      const cipher = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).cipher;
      for (const user of users) {
        const plain = await new StandInProtector(user).unprotect(cipher).catch(() => null);
        // only a kept key's text; a planted stand-in value that is no key is not one of them
        const m = plain ? /^lattice-(?:person|device)-key:v1:(.+)$/.exec(plain) : null;
        if (m) out.push(m[1]!);
      }
    }
  }
  return out;
}

describe('identity routes: who may change anything', () => {
  it('every route that changes something needs the approval token and the app\'s Origin, the route itself checking both before its body; reads need only the page key', async () => {
    const f = fixture();
    const owned = identityRoutes(f.ctx);
    const changes = owned.filter((r) => r.method !== 'get'), reads = owned.filter((r) => r.method === 'get');
    expect(changes.length).toBeGreaterThanOrEqual(12);
    expect(reads.map((r) => r.path).sort()).toEqual(['/collab/identity', '/collab/identity/devices']);
    const before = snapshot(f.config.dataDir);
    const origin = `http://127.0.0.1:${f.ctx.config.port}`, token = f.ctx.orchestration.approvalToken;
    for (const r of changes) {
      const url = `/api${r.path}`, method = r.method.toUpperCase();
      // past the service's own guard (page key, no Origin from a same-origin fetch): the route's check refuses a missing Origin
      const noOrigin = await call(f.app, method, url, {}, { 'x-agentic-os-approval': token });
      expect([r.path, noOrigin.status, noOrigin.json?.code, noOrigin.json?.error]).toEqual([r.path, 403, 'FORBIDDEN', APPROVAL_TEXT]);
      const noToken = await call(f.app, method, url, {}, { origin });
      expect([r.path, noToken.status, noToken.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      const wrongToken = await call(f.app, method, url, {}, { origin, 'x-agentic-os-approval': 'not-the-token' });
      expect([r.path, wrongToken.status, wrongToken.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      // with both, the body is read and checked (bounded strict schemas)
      const owner = await f.act(method, url, { unexpected: true });
      expect([r.path, owner.status]).toEqual([r.path, 400]);
    }
    expect(snapshot(f.config.dataDir)).toEqual(before);
    for (const r of reads) expect([r.path, (await call(f.app, 'GET', `/api${r.path}`)).status]).toEqual([r.path, 200]);
  });

  it('no identity request body above 128 KiB is read: 413 before the schema', async () => {
    const f = fixture();
    const big = { code: `LDG1-${'A'.repeat(200 * 1024)}`, personId: 'pid1_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' };
    for (const route of ['/api/collab/identity/devices/import', '/api/collab/identity/devices/import/preview', '/api/collab/identity/restore']) {
      const got = await f.act('POST', route, big);
      expect([route, got.status, got.json?.code]).toEqual([route, 413, 'TOO_LARGE']);
    }
    // below the limit, the schema's own bound answers
    expect((await f.act('POST', '/api/collab/identity/devices/import/preview', { code: `LDG1-${'A'.repeat(90 * 1024)}` })).status).toBe(400);
  });

  it('with the module off, every identity route answers 404 MODULE_OFF and nothing is made', async () => {
    const { app, ctx } = testApp({ modulesOff: ['collaboration'] });
    const owned = identityRoutes(ctx);
    // 14, raise-floor (package 2D's fix pass: the person confirms a re-issue above a host's signed floor) and its preview
    // (second fix pass)
    expect(owned.length).toBe(16);
    for (const r of owned) {
      const got = await call(app, r.method.toUpperCase(), `/api${r.path}`, r.method === 'get' ? undefined : { displayName: 'x' }, ownerAct(ctx));
      expect([r.path, got.status, got.json]).toEqual([r.path, 404, { error: moduleOffText('collaboration'), code: 'MODULE_OFF', module: 'collaboration' }]);
    }
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'collab'))).toBe(false);
  });

  it('names and avatars are checked at the route: a name that reorders text and an avatar that is a path are refused', async () => {
    const f = fixture();
    expect((await f.act('POST', '/api/collab/identity/create', { displayName: `Bob${String.fromCodePoint(0x202e)}evil` })).status).toBe(400);
    expect((await f.act('POST', '/api/collab/identity/create', { displayName: 'Tester', avatar: '../../page.key' })).status).toBe(400);
    expect(fs.existsSync(path.join(f.config.dataDir, 'collab'))).toBe(false);
    expect((await f.act('POST', '/api/collab/identity/create', { displayName: 'Tester', avatar: AVATAR })).json).toMatchObject({ profile: { displayName: 'Tester', avatar: AVATAR } });
  });
});

describe('identity routes: A01, an existing installation is unchanged until an identity is set up', () => {
  it('the module on, started, and its identity asked for: no file, no secret-store entry, no change to any existing data', async () => {
    const { app, ctx, config } = testApp();
    expect(ctx.collab).toBeInstanceOf(CollabService);
    // what the service's own start does for the module, in a service that is not the real one
    collaborationModule.start!(ctx, { real: false });
    await call(app, 'GET', '/api/health');
    const before = snapshot(config.dataDir);
    // the service the context made, with the real protector: nothing exists, so nothing is decrypted or spawned
    expect((await call(app, 'GET', '/api/collab/identity')).json).toMatchObject({ state: 'none', personId: null, keys: null });
    expect((await call(app, 'GET', '/api/collab/identity/devices')).json).toEqual({ role: null, personId: null, devices: [], revocationSeq: 0 });
    expect(ctx.collab!.identity.publicIdentity()).toBeNull();
    expect(ctx.collab!.identity.revocationsSince(0)).toEqual({ counter: 0, statements: [] });
    await ctx.collab!.identity.lock();
    expect(snapshot(config.dataDir)).toEqual(before);
    expect(fs.existsSync(path.join(config.dataDir, 'collab'))).toBe(false);
    // the owner's deliberate act is the first thing that writes (on a stand-in for DPAPI)
    ctx.collab = new CollabService({ dataDir: config.dataDir, identity: { protector: new StandInProtector(), log: () => undefined } });
    const made = await call(app, 'POST', '/api/collab/identity/create', { displayName: 'Tester' }, ownerAct(ctx));
    expect(made.status).toBe(200);
    const after = snapshot(config.dataDir);
    const added = Object.keys(after).filter((k) => !(k in before)).sort();
    expect(added).toEqual(['collab/identity/device-key.2.json', 'collab/identity/identity.json', 'collab/identity/person-key.1.json']);
    for (const k of Object.keys(before)) if (!k.startsWith('collab/')) expect([k, after[k]]).toEqual([k, before[k]]);
  });
});

describe('identity routes: every route\'s answers, the backup round trip, and nothing private anywhere', () => {
  it('through every route and the 500 path, no key text and no passphrase is in any answer, console line or log line', async () => {
    const out: string[] = [];
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { out.push(a.map((x) => (x instanceof Error ? `${x.message} ${x.stack ?? ''}` : String(x))).join(' ')); });
    const a = fixture(), b = fixture();
    const answers: string[] = [];
    const keep = <T extends { status: number; json: unknown }>(r: T): T => { answers.push(JSON.stringify(r.json)); return r; };

    // A holds the person key
    const made = keep(await a.act('POST', '/api/collab/identity/create', { displayName: 'Tester', deviceLabel: 'Desk PC' }));
    expect(made.json).toMatchObject({ state: 'ready', role: 'person' });
    keep(await a.act('POST', '/api/collab/identity/profile', { avatar: AVATAR }));
    keep(await call(a.app, 'GET', '/api/collab/identity'));
    keep(await call(a.app, 'GET', '/api/collab/identity/devices'));
    const short = keep(await a.act('POST', '/api/collab/identity/backup', { passphrase: 'short' }));
    expect([short.status, short.json.issues]).toEqual([400, ['passphrase: A backup passphrase is at least 12 characters.']]);
    const file = await download(a, PASS);
    expect(file.status).toBe(200);
    expect(file.headers.get('content-type')).toBe('application/octet-stream');
    expect(file.headers.get('content-disposition')).toMatch(/^attachment; filename="lattice-aspect-identity-\d{4}-\d{2}-\d{2}\.lattice-identity"$/);
    expect(file.headers.get('cache-control')).toBe('no-store');
    expect(Buffer.from(file.bytes.subarray(0, 16)).toString()).toBe('LATTICE-IDENTITY');

    // B becomes a second device of A's person: prepare, authorise on A, preview and import on B
    const pending = keep(await b.act('POST', '/api/collab/identity/prepare-device', { deviceLabel: 'Laptop' }));
    const given = keep(await a.act('POST', '/api/collab/identity/devices/authorise', { code: pending.json.deviceCode, label: 'Laptop' }));
    expect(given.status).toBe(200);
    const preview = keep(await b.act('POST', '/api/collab/identity/devices/import/preview', { code: given.json.delegationCode }));
    expect(preview.json).toMatchObject({ personId: made.json.personId, fingerprint: made.json.fingerprint, offeredName: 'Tester' });
    const wrong = keep(await b.act('POST', '/api/collab/identity/devices/import', { code: given.json.delegationCode, personId: 'pid1_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }));
    expect([wrong.status, wrong.json.code]).toEqual([409, 'WRONG_PERSON']);
    const bound = keep(await b.act('POST', '/api/collab/identity/devices/import', { code: given.json.delegationCode, personId: preview.json.personId }));
    expect(bound.json).toMatchObject({ state: 'ready', personId: made.json.personId });
    // another device authorised and revoked on A
    const third = keep(await a.act('POST', '/api/collab/identity/devices/authorise', { code: deviceCode(createDeviceKey(cryptoRandom).deviceId) }));
    keep(await a.act('POST', '/api/collab/identity/devices/revoke', { deviceId: third.json.device.deviceId }));
    // a floor from A's person key restored on D, as a host carries it: previewed on A, then raised with that confirm
    const d = fixture();
    keep(await d.act('POST', '/api/collab/identity/restore', { file: Buffer.from(file.bytes).toString('base64'), passphrase: PASS }));
    const statement = d.ctx.collab!.identity.revocationsSince(0).statements.at(-1)!.statement;
    const floor = keep(await a.act('POST', '/api/collab/identity/raise-floor/preview', { statement }));
    expect(floor.json).toMatchObject({ satisfied: false, voided: [{ deviceId: bound.json.deviceId, label: 'Laptop' }] });
    const raised = keep(await a.act('POST', '/api/collab/identity/raise-floor', { statement, confirm: floor.json.confirm }));
    expect(raised.json).toMatchObject({ status: { state: 'ready' }, engine: 'later' });
    keep(await a.act('POST', '/api/collab/identity/raise-floor/preview', { statement }));
    keep(await a.act('POST', '/api/collab/identity/raise-floor', { statement, confirm: floor.json.confirm }));
    keep(await a.act('POST', '/api/collab/identity/lock', {}));

    // a Windows reset on A: wrong passphrase, tampered file and a non-backup change nothing; the restore works
    a.useService('user-b');
    const lost = keep(await call(a.app, 'GET', '/api/collab/identity'));
    expect(lost.json).toMatchObject({ state: 'unreadable', recovery: ['restore', 'fresh', 'prepare-device'], confirmNeeded: true });
    const confirm = { personId: lost.json.personId, deviceId: lost.json.deviceId };
    const b64 = Buffer.from(file.bytes).toString('base64');
    const noConfirm = keep(await a.act('POST', '/api/collab/identity/restore', { file: b64, passphrase: PASS }));
    expect([noConfirm.status, noConfirm.json.code]).toEqual([409, 'CONFIRM_REQUIRED']);
    const before = snapshot(a.config.dataDir);
    const badPass = keep(await a.act('POST', '/api/collab/identity/restore', { file: b64, passphrase: 'not the right passphrase', confirm }));
    expect([badPass.status, badPass.json.code]).toEqual([400, 'WRONG_PASSPHRASE']);
    const tampered = new Uint8Array(file.bytes);
    tampered[tampered.length - 20] = tampered[tampered.length - 20]! ^ 0x01;
    const damaged = keep(await a.act('POST', '/api/collab/identity/restore', { file: Buffer.from(tampered).toString('base64'), passphrase: PASS, confirm }));
    expect([damaged.status, damaged.json.code]).toEqual([400, 'BACKUP_DAMAGED']);
    const notOne = keep(await a.act('POST', '/api/collab/identity/restore', { file: Buffer.from('hello').toString('base64'), passphrase: PASS, confirm }));
    expect([notOne.status, notOne.json.code]).toEqual([400, 'NOT_A_BACKUP']);
    expect(snapshot(a.config.dataDir)).toEqual(before);
    const restored = keep(await a.act('POST', '/api/collab/identity/restore', { file: b64, passphrase: PASS, confirm }));
    expect(restored.json.restored).toMatchObject({ personId: made.json.personId, samePerson: true, previousDeviceId: made.json.deviceId, previousDeviceAuthorised: false });
    expect(restored.json.status).toMatchObject({ state: 'ready', profile: { displayName: 'Tester', avatar: AVATAR } });
    const devices = keep(await call(a.app, 'GET', '/api/collab/identity/devices'));
    expect(devices.json.devices.find((d: { thisDevice: boolean }) => d.thisDevice).deviceId).toBe(restored.json.status.deviceId);

    // this device's key lost again (another sign-in's ciphertext): a new device key, then a fresh identity
    const read = readIdentityRecord(a.config.dataDir);
    if (read.kind !== 'ok') throw new Error('no identity');
    fs.writeFileSync(path.join(a.config.dataDir, keyFile('device', read.record.keys.device)), JSON.stringify({ version: 1, protector: 'memory-test', cipher: await new StandInProtector('user-z').protect('lattice-not-this-one'), savedAt: new Date().toISOString() }));
    a.useService('user-b');
    const partial = keep(await call(a.app, 'GET', '/api/collab/identity'));
    expect(partial.json.state).toBe('partial');
    const recovered = keep(await a.act('POST', '/api/collab/identity/recover-device', { confirm: { personId: partial.json.personId, deviceId: partial.json.deviceId } }));
    expect(recovered.json.status.state).toBe('ready');
    const fresh = keep(await a.act('POST', '/api/collab/identity/fresh', { displayName: 'Someone new', confirm: { personId: recovered.json.status.personId, deviceId: recovered.json.status.deviceId } }));
    expect(fresh.json).toMatchObject({ state: 'ready', retired: [expect.objectContaining({ personId: made.json.personId })] });
    // B prepared again: it holds a delegation, so it needs the confirm
    const again = keep(await b.act('POST', '/api/collab/identity/prepare-device', { confirm: { personId: bound.json.personId, deviceId: bound.json.deviceId } }));
    expect(again.json.state).toBe('pending');

    // the 500 path: a protector failing with no code reaches lib/http.ts fail, which logs the error
    const c = fixture();
    const failing = new StandInProtector('user-a');
    failing.protect = () => Promise.reject(new Error('the stand-in failed without a code'));
    c.useService(failing);
    const crashed = keep(await c.act('POST', '/api/collab/identity/create', { displayName: 'Tester' }));
    expect(crashed.status).toBe(500);
    expect(out.some((l) => l.includes('[api]'))).toBe(true);

    const secrets = [...await keptKeys(a.config.dataDir, ['user-a', 'user-b', 'user-z']), ...await keptKeys(b.config.dataDir, ['user-a']), ...await keptKeys(d.config.dataDir, ['user-a'])];
    // A: the first person key, two device keys, the restored device, the recovered device and the fresh person's two; B: two device keys
    expect(secrets.length).toBeGreaterThanOrEqual(8);
    expect(secrets.every((s) => s.length >= 43)).toBe(true);
    const everything = [...answers, ...out, ...a.logs, ...b.logs, ...c.logs, ...d.logs];
    expect(a.logs.length).toBeGreaterThan(0);
    for (const text of everything) {
      for (const s of secrets) expect(text).not.toContain(s);
      expect(text).not.toContain(PASS);
      expect(text).not.toContain('not the right passphrase');
    }
    // the backup file is encrypted: neither the person seed's text nor its bytes are in it
    const personSeed = (await keptKeys(a.config.dataDir, ['user-a']))[0]!;
    expect(Buffer.from(file.bytes).includes(Buffer.from(personSeed, 'base64url'))).toBe(false);
    expect(Buffer.from(file.bytes).toString('latin1')).not.toContain(personSeed);
  });
});

describe('identity routes: answering a host\'s floor in two steps (second fix pass)', () => {
  it('the preview names the floor, whether it is met, the devices that lose access by label and the confirm, and changes nothing; the raise needs exactly that confirm', async () => {
    const f = fixture(), elsewhere = fixture();
    const made = (await f.act('POST', '/api/collab/identity/create', { displayName: 'Tester' })).json;
    const laptop = (await f.act('POST', '/api/collab/identity/devices/authorise', { code: deviceCode(createDeviceKey(cryptoRandom).deviceId), label: 'Laptop' })).json;
    const file = await download(f, PASS);
    expect((await elsewhere.act('POST', '/api/collab/identity/restore', { file: Buffer.from(file.bytes).toString('base64'), passphrase: PASS })).status).toBe(200);
    const statement = elsewhere.ctx.collab!.identity.revocationsSince(0).statements.at(-1)!.statement;
    const before = snapshot(f.config.dataDir);
    const preview = await f.act('POST', '/api/collab/identity/raise-floor/preview', { statement });
    expect(preview.status).toBe(200);
    expect(preview.json).toEqual({
      floor: expect.any(Number), satisfied: false, personId: made.personId, deviceId: made.deviceId, delegationSeq: 1,
      devicesVoided: [laptop.device.deviceId], voided: [{ deviceId: laptop.device.deviceId, label: 'Laptop' }],
      confirm: { personId: made.personId, deviceId: made.deviceId, digest: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) },
    });
    expect(snapshot(f.config.dataDir)).toEqual(before);
    // the person and device alone are refused by the route's schema; a digest that is not the preview's by the service
    expect((await f.act('POST', '/api/collab/identity/raise-floor', { statement, confirm: { personId: made.personId, deviceId: made.deviceId } })).status).toBe(400);
    const stale = await f.act('POST', '/api/collab/identity/raise-floor', { statement, confirm: { ...preview.json.confirm, digest: 'A'.repeat(43) } });
    expect([stale.status, stale.json.code]).toEqual([409, 'CONFIRM_REQUIRED']);
    expect(snapshot(f.config.dataDir)).toEqual(before);
    const raised = await f.act('POST', '/api/collab/identity/raise-floor', { statement, confirm: preview.json.confirm });
    expect([raised.status, raised.json.status.state, raised.json.status.deviceId, raised.json.engine]).toEqual([200, 'ready', made.deviceId, 'later']);
    // met now: the preview says so, and the same statement again changes nothing
    expect((await f.act('POST', '/api/collab/identity/raise-floor/preview', { statement })).json).toMatchObject({ satisfied: true, devicesVoided: [], voided: [], confirm: null });
    const after = snapshot(f.config.dataDir);
    const replay = await f.act('POST', '/api/collab/identity/raise-floor', { statement, confirm: preview.json.confirm });
    expect([replay.status, replay.json.code]).toEqual([409, 'ALREADY_ABOVE']);
    expect(snapshot(f.config.dataDir)).toEqual(after);
    const devices = (await call(f.app, 'GET', '/api/collab/identity/devices')).json;
    expect(devices.devices.find((x: { deviceId: string }) => x.deviceId === laptop.device.deviceId).status).toBe('revoked');
  });
});

describe('identity routes: the remote door', () => {
  it('a paired device reads, changes labels, really revokes another device and locks; it cannot revoke the PC\'s own device, and never sets up, restores, backs up, authorises or imports', async () => {
    const f = fixture();
    const made = await f.act('POST', '/api/collab/identity/create', { displayName: 'Tester' });
    expect(made.status).toBe(200);
    const other = await f.act('POST', '/api/collab/identity/devices/authorise', { code: deviceCode(createDeviceKey(cryptoRandom).deviceId), label: 'Old laptop' });
    expect(other.status).toBe(200);
    const client = path.join(f.root, 'client-build');
    fs.mkdirSync(client, { recursive: true });
    fs.writeFileSync(path.join(client, 'index.html'), '<!doctype html><title>Lattice Aspect (stand-in build)</title>');
    const door = createRemoteApp(f.ctx, { clientDir: client });
    const served = { host: HOST, 'x-forwarded-host': HOST, 'x-forwarded-for': '100.64.0.7', 'x-forwarded-proto': 'https', 'tailscale-user-login': LOGIN };
    const viaServe = async (method: string, url: string, o: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) => {
      const headers: Record<string, string> = { ...served, ...(o.cookie ? { cookie: o.cookie } : {}), ...(method === 'GET' ? {} : { origin: DOOR_ORIGIN }), ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...o.headers };
      const res = await door.request(`https://${HOST}${url}`, { method, headers, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
      const text = await res.text();
      let json: any = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
      return { status: res.status, json };
    };
    expect((await f.act('POST', '/api/remote/switch', { enabled: true })).status).toBe(200);
    const p = (await viaServe('POST', '/api/remote/pair', { body: { name: 'iPad' } })).json;
    expect((await f.act('POST', `/api/remote/pairings/${p.pairingId}/approve`)).status).toBe(200);
    const claim = await door.request(`https://${HOST}/api/remote/claim/${p.pairingId}`, { headers: { ...served, 'x-agentic-os-claim': p.claimSecret } });
    const cookie = claim.headers.get('set-cookie')!.split(';')[0]!;
    const token = { 'x-agentic-os-approval': f.ctx.orchestration.approvalToken };

    expect((await viaServe('GET', '/api/collab/identity', { cookie })).json).toMatchObject({ state: 'ready' });
    expect((await viaServe('GET', '/api/collab/identity/devices', { cookie })).status).toBe(200);
    const confirm = { personId: made.json.personId, deviceId: made.json.deviceId };
    const pcOnly: Array<[string, unknown]> = [
      ['/collab/identity/create', { displayName: 'x' }], ['/collab/identity/prepare-device', { confirm }], ['/collab/identity/fresh', { displayName: 'x', confirm }],
      ['/collab/identity/restore', { file: 'AAAA', passphrase: PASS, confirm }], ['/collab/identity/recover-device', { confirm }], ['/collab/identity/backup', { passphrase: PASS }],
      ['/collab/identity/devices/authorise', { code: 'x' }], ['/collab/identity/devices/import/preview', { code: 'x' }], ['/collab/identity/devices/import', { code: 'x', personId: made.json.personId }],
      ['/collab/identity/raise-floor', { statement: { body: 'AAAA', signature: 'A'.repeat(86) }, confirm: { ...confirm, digest: 'A'.repeat(43) } }],
      ['/collab/identity/raise-floor/preview', { statement: { body: 'AAAA', signature: 'A'.repeat(86) } }],
    ];
    const before = snapshot(f.config.dataDir);
    for (const [route, body] of pcOnly) {
      expect(IDENTITY_DOOR_ALLOWED.has(route)).toBe(false);
      const got = await viaServe('POST', `/api${route}`, { cookie, body, headers: token });
      expect([route, got.status, got.json.code]).toEqual([route, 403, 'FORBIDDEN']);
      expect(got.json.error).toMatch(/only in Lattice Aspect on the PC/);
    }
    expect(snapshot(f.config.dataDir)).toEqual(before);
    // the PC's own device cannot be revoked, by the door or anyone
    const own = await viaServe('POST', '/api/collab/identity/devices/revoke', { cookie, body: { deviceId: made.json.deviceId }, headers: token });
    expect([own.status, own.json.code]).toEqual([409, 'OWN_DEVICE']);
    // another device is revoked for real, with a signed revocation the PC keeps
    const revoked = await viaServe('POST', '/api/collab/identity/devices/revoke', { cookie, body: { deviceId: other.json.device.deviceId }, headers: token });
    expect(revoked.status).toBe(200);
    expect(revoked.json).toMatchObject({ revoked: other.json.device.deviceId, revocationSeq: expect.any(Number) });
    const after = (await call(f.app, 'GET', '/api/collab/identity/devices')).json;
    expect(Object.fromEntries(after.devices.map((d: { deviceId: string; status: string }) => [d.deviceId, d.status]))).toEqual({ [made.json.deviceId]: 'authorised', [other.json.device.deviceId]: 'revoked' });
    expect(f.ctx.collab!.identity.revocationsSince(0).statements).toHaveLength(1);
    expect((await viaServe('POST', '/api/collab/identity/profile', { cookie, body: { displayName: 'From the iPad' }, headers: token })).json).toMatchObject({ profile: { displayName: 'From the iPad' } });
    expect((await viaServe('POST', '/api/collab/identity/lock', { cookie, body: {}, headers: token })).json).toEqual({ ok: true });
    // and without the token, the door refuses even what it allows
    expect((await viaServe('POST', '/api/collab/identity/lock', { cookie, body: {} })).status).toBe(403);
  });
});

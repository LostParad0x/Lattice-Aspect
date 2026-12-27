import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { call, testApp, tmpDir } from './helpers.js';
import { atFileEnd } from './file-end.js';
import { HealthService } from '../health/service.js';
import { healthChecks, hermeticMachine, type HealthSources } from '../health/checks.js';
import { dateOnly, keyFindings, keyFix, keyNotices, keyStage } from '../health/keys.js';
import { NotificationCenter } from '../notifications/center.js';
import { Backend } from '../mcp-gateway/backend.js';
import { outputs } from '../mcp-gateway/contracts.js';
import { invoke } from '../mcp-gateway/tools.js';
import { Credentials, hashToken, type Registry } from '../mcp-gateway/security.js';
import { GATEWAY_STATUS_FRESH_MS, clientExpiries, codeStamp, contractStamp, gatewayStatusFile, gatewayStatusSchema, publishGatewayStatus, readGatewayStatus } from '../mcp-gateway/status.js';
import { readUpdateMarker, updateInProgress } from '../mcp-gateway/updating.js';
import { parseTarget, type Notice } from '../../shared/notifications.js';

/**
 * Health in one place (upgrade plan 1.7, 2026-11-10): a gateway key's expiry. What the gateway publishes about its own
 * clients, the warnings a week and a day before a key lapses and once it has, and the proof that no token, hash or other
 * key material reaches the health list, a notification or the gateway's own answer. Registries here are the tests' own,
 * made in their TEMP with keys that never left this file.
 */
const HOUR = 3_600_000, DAY = 24 * HOUR, MIN = 60_000;
/** Midday UTC, so the date reads the same on any PC's clock. */
const EXPIRES = '2026-11-26T12:00:00.000Z', E = Date.parse(EXPIRES);
afterEach(() => { vi.restoreAllMocks(); });

/** A registry as the gateway keeps it: an id, a token hash, scopes and an expiry per client. The raw tokens stay here. */
function registryFixture(clients: Array<{ id: string; expiresAt: string; revoked?: boolean }> = [{ id: 'nova', expiresAt: EXPIRES }]) {
  const dir = tmpDir('aos-keys-'), file = path.join(dir, 'clients.json');
  const secrets = new Map<string, { token: string; hash: string }>();
  const write = (list: Array<{ id: string; expiresAt: string; revoked?: boolean }>) => {
    const registry: Registry = { version: 1, clients: list.map((c) => {
      const token = 'aos_mcp_' + randomBytes(32).toString('base64url'), hash = hashToken(token);
      secrets.set(`${c.id}:${c.expiresAt}`, { token, hash });
      return { id: c.id, tokenHash: hash, scopes: ['get_system_status', 'send_message'], expiresAt: c.expiresAt, ...(c.revoked ? { revokedAt: '2026-11-01T00:00:00.000Z' } : {}) };
    }) };
    fs.writeFileSync(file, JSON.stringify(registry, null, 2));
  };
  write(clients);
  /** Every secret string a registry of this fixture ever held. */
  const material = () => [...secrets.values()].flatMap((s) => [s.token, s.hash, s.token.slice(8)]);
  return { dir, file, write, material, credentials: new Credentials(file), statusFile: path.join(dir, 'gateway-status.json') };
}

/** The whole chain on stand-ins: the gateway's publisher, the key check, the list, and the notification center, on one clock. */
function chain(clients?: Parameters<typeof registryFixture>[0]) {
  const r = registryFixture(clients), dataDir = tmpDir('aos-keys-data-');
  const clock = { now: E - 30 * DAY };
  const publisher = publishGatewayStatus({ file: r.statusFile, port: 4875, registry: () => r.credentials.read(), now: () => clock.now, everyMs: 3_600_000 });
  atFileEnd(() => publisher.stop());
  let center = new NotificationCenter(dataDir, {}, { now: () => clock.now });
  const said: Notice[] = [];
  const sources = { now: () => clock.now, gatewayFiles: () => ({ port: 4875, setUp: true, status: readGatewayStatus(r.statusFile), contracts: contractStamp() }) } as unknown as HealthSources;
  const health = new HealthService(healthChecks(sources, { notify: (due) => { said.push(...center.health(due)); } }).filter((c) => c.id === 'gateway-keys'), { now: () => clock.now });
  /** Move the clock, let the gateway publish as it does every five minutes, and run the check. */
  const at = async (ms: number) => { clock.now = ms; publisher.write(); return (await health.run('gateway-keys')).rows; };
  return { ...r, dataDir, clock, publisher, health, said, at, center: () => center, restartCenter: () => { center = new NotificationCenter(dataDir, {}, { now: () => clock.now }); } };
}

describe('what the gateway publishes about its clients', () => {
  it('is each client\'s id, expiry and scope names and nothing else, with revoked clients left out', () => {
    const r = registryFixture([{ id: 'nova', expiresAt: EXPIRES }, { id: 'orion', expiresAt: '2026-11-01T12:00:00.000Z' }, { id: 'kepler', expiresAt: '2026-12-01T12:00:00.000Z', revoked: true }]);
    const listed = clientExpiries(r.credentials.read()), scopes = ['get_system_status', 'send_message'];
    expect(listed).toEqual([{ id: 'nova', expiresAt: EXPIRES, scopes }, { id: 'orion', expiresAt: '2026-11-01T12:00:00.000Z', scopes }]);
    for (const c of listed) expect(Object.keys(c).sort()).toEqual(['expiresAt', 'id', 'scopes']);
    // a scope that is not a tool name is no status (4b.3): only names from the fixed list can be published
    expect(gatewayStatusSchema.safeParse({ version: 1, writtenAt: EXPIRES, startedAt: EXPIRES, pid: 1, port: 4875, contracts: 'a'.repeat(16), codeChanged: false, clients: [{ id: 'nova', expiresAt: EXPIRES, scopes: ['aos_mcp_secret'] }] }).success).toBe(false);
  });

  it('writes a status in one strict shape: its process, port, start, contracts, whether its code changed, and the clients', () => {
    const r = registryFixture(), now = E - 20 * DAY;
    const p = publishGatewayStatus({ file: r.statusFile, port: 4875, registry: () => r.credentials.read(), now: () => now, everyMs: 3_600_000 });
    try {
      const text = fs.readFileSync(r.statusFile, 'utf8'), status = JSON.parse(text);
      expect(Object.keys(status).sort()).toEqual(['clients', 'codeChanged', 'contracts', 'pid', 'port', 'startedAt', 'version', 'writtenAt']);
      expect(status).toMatchObject({ version: 1, pid: process.pid, port: 4875, codeChanged: false, contracts: contractStamp(), clients: [{ id: 'nova', expiresAt: EXPIRES }], writtenAt: new Date(now).toISOString(), startedAt: new Date(now).toISOString() });
      expect(gatewayStatusSchema.safeParse(status).success).toBe(true);
      expect(readGatewayStatus(r.statusFile)).toEqual(status);
      // nothing of the registry but ids, dates and (since 4b.3, for the Connections panel) scope names is in the file
      for (const secret of r.material()) expect(text).not.toContain(secret);
      for (const word of ['tokenHash', 'revokedAt', 'aos_mcp_', 'clients.json']) expect(text).not.toContain(word);
      expect(status.clients[0].scopes).toEqual(['get_system_status', 'send_message']);
      expect(fs.readdirSync(r.dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    } finally { p.stop(); }
  });

  it('says so when the registry cannot be read, and when its own code changed on disk after it started', () => {
    const r = registryFixture(), code = tmpDir('aos-gw-code-');
    fs.writeFileSync(path.join(code, 'tools.ts'), 'export const a = 1;\n');
    const p = publishGatewayStatus({ file: r.statusFile, port: 4875, registry: () => r.credentials.read(), codeDir: code, everyMs: 3_600_000 });
    try {
      expect(readGatewayStatus(r.statusFile)).toMatchObject({ codeChanged: false, clients: [{ id: 'nova' }] });
      fs.writeFileSync(r.file, '{ not a registry');
      fs.writeFileSync(path.join(code, 'tools.ts'), 'export const a = 2;\n');
      expect(p.write()).toBe(true);
      const status = readGatewayStatus(r.statusFile)!;
      expect(status.codeChanged).toBe(true);
      expect(status).not.toHaveProperty('clients');
      // the same content again is the same code: a rebuild that changes nothing is no change
      fs.writeFileSync(path.join(code, 'tools.ts'), 'export const a = 1;\n');
      p.write();
      expect(readGatewayStatus(r.statusFile)!.codeChanged).toBe(false);
    } finally { p.stop(); }
  });

  it('never throws: a status that cannot be written is simply not published', () => {
    const r = registryFixture(), blocked = path.join(r.file, 'under-a-file', 'status.json');
    const p = publishGatewayStatus({ file: blocked, port: 4875, registry: () => r.credentials.read(), everyMs: 3_600_000 });
    try { expect(p.write()).toBe(false); expect(readGatewayStatus(blocked)).toBeUndefined(); } finally { p.stop(); }
  });

  it('is read only in exactly that shape: a file with any other field, or of another kind, is no status', () => {
    const r = registryFixture(), hash = hashToken('aos_mcp_' + 'x'.repeat(43));
    const good = { version: 1, writtenAt: EXPIRES, startedAt: EXPIRES, pid: 1, port: 4875, contracts: 'a'.repeat(16), codeChanged: false, clients: [{ id: 'nova', expiresAt: EXPIRES }] };
    const bad: unknown[] = [
      { ...good, clients: [{ id: 'nova', expiresAt: EXPIRES, tokenHash: hash }] },
      { ...good, registry: { clients: [{ id: 'nova', tokenHash: hash }] } },
      { ...good, clients: [{ id: 'Nova!', expiresAt: EXPIRES }] },
      { ...good, clients: [{ id: 'nova', expiresAt: 'soon' }] },
      { ...good, version: 2 },
      { ...good, clients: Array.from({ length: 129 }, (_, i) => ({ id: `c${i}x`, expiresAt: EXPIRES })) },
      'aos_mcp_token', null, [],
    ];
    fs.writeFileSync(r.statusFile, JSON.stringify(good));
    expect(readGatewayStatus(r.statusFile)).toEqual(good);
    for (const value of bad) { fs.writeFileSync(r.statusFile, JSON.stringify(value)); expect(readGatewayStatus(r.statusFile), JSON.stringify(value).slice(0, 80)).toBeUndefined(); }
    fs.writeFileSync(r.statusFile, '{ not json');
    expect(readGatewayStatus(r.statusFile)).toBeUndefined();
    fs.writeFileSync(r.statusFile, JSON.stringify({ ...good, pad: 'x'.repeat(70_000) }));
    expect(readGatewayStatus(r.statusFile)).toBeUndefined();
    expect(readGatewayStatus(path.join(r.dir, 'missing.json'))).toBeUndefined();
  });

  it('is kept beside the leases folder, or where a test names it', () => {
    expect(gatewayStatusFile({})).toMatch(/[\\/]\.agentic-os[\\/]gateway-status\.json$/);
    expect(gatewayStatusFile({ AOS_GATEWAY_STATUS: path.resolve('x', 'status.json') })).toBe(path.resolve('x', 'status.json'));
    // this test file's own: no test reads or writes the real one (temp-sandbox.ts)
    expect(gatewayStatusFile()).toBe(process.env.AOS_GATEWAY_STATUS);
    expect(gatewayStatusFile().startsWith(process.env.TEMP!)).toBe(true);
    expect(contractStamp()).toMatch(/^[a-f0-9]{16}$/);
    expect(codeStamp()).toMatch(/^[a-f0-9]{16}$/);
    expect(codeStamp(path.join(tmpDir(), 'no-such-folder'))).toBeUndefined();
  });
});

describe('the stages of a key', () => {
  it('nothing more than a week out; then the week\'s warning, the last day\'s, lapsed, and after a week retired', () => {
    const stage = (left: number) => keyStage(EXPIRES, E - left);
    expect([stage(30 * DAY), stage(8 * DAY), stage(7 * DAY + 1)]).toEqual([undefined, undefined, undefined]);
    expect([stage(7 * DAY), stage(3 * DAY), stage(DAY + 1)]).toEqual(['week', 'week', 'week']);
    expect([stage(DAY), stage(HOUR), stage(1)]).toEqual(['day', 'day', 'day']);
    expect([stage(0), stage(-HOUR), stage(-7 * DAY)]).toEqual(['lapsed', 'lapsed', 'lapsed']);
    expect(stage(-7 * DAY - 1)).toBeUndefined();
    expect(keyStage('not a date', E)).toBeUndefined();
  });

  it('a row per client, soonest to lapse first: what each means, in words, with the fix on the rows that need one', () => {
    const now = E - 6 * DAY;
    const [retired, lapsed, soon, far] = keyFindings([{ id: 'far', expiresAt: new Date(now + 20 * DAY).toISOString() }, { id: 'nova', expiresAt: EXPIRES }, { id: 'orion', expiresAt: new Date(now - 2 * DAY).toISOString() }, { id: 'kepler', expiresAt: new Date(now - 9 * DAY).toISOString() }], now);
    expect(retired).toMatchObject({ part: 'kepler', title: 'Gateway key: kepler', state: 'ok' });
    expect(retired!.sentence).toBe(`The key of “kepler” expired on ${dateOnly(new Date(now - 9 * DAY).toISOString())} and hasn’t been replaced, so it counts as retired. Revoke it to remove it from this list.`);
    expect(retired).not.toHaveProperty('fix');
    expect(lapsed).toMatchObject({ part: 'orion', state: 'failing', fix: keyFix('orion') });
    expect(lapsed!.sentence).toBe(`The key of “orion” expired on ${dateOnly(new Date(now - 2 * DAY).toISOString())}, 2 days ago, so the gateway no longer accepts it.`);
    expect(soon).toMatchObject({ part: 'nova', state: 'warning', sentence: 'The key of “nova” expires on 2026-11-26, in 6 days. After that, the gateway won’t accept it.', fix: keyFix('nova') });
    expect(far).toMatchObject({ part: 'far', state: 'ok' });
    expect(far!.sentence).toMatch(/in 20 days\.$/);
    // the last hours are said in hours
    expect(keyFindings([{ id: 'nova', expiresAt: EXPIRES }], E - 9 * HOUR)[0]!.sentence).toBe('The key of “nova” expires on 2026-11-26, in 9 hours. After that, the gateway won’t accept it.');
  });

  it.skip('the fix names the rotation: Nova\'s own script, which keeps its id; the owner utility for any other client', () => {
    expect(keyFix('nova')).toBe('Run “node scripts/rotate-nova-key.mjs” in the Lattice Aspect folder, then paste the new key into Grok’s connector as it tells you. The name stays nova, and the old key stops working straight away.');
    expect(keyFix('orion')).toBe('Rotate its key in Connections, or revoke it there if orion isn’t used any more.');
    for (const id of ['nova', 'orion']) expect(keyFix(id).length).toBeLessThanOrEqual(200);
    // the script and the utility it names are the repository's own
    expect(fs.existsSync(path.resolve('scripts', 'rotate-nova-key.mjs'))).toBe(true);
    expect(fs.readFileSync(path.resolve('server', 'mcp-gateway', 'clients.ts'), 'utf8')).toContain("action === 'rotate'");
  });

  it('a notice names the client and the date only, with what to do, and is keyed by the client, its expiry and the stage', () => {
    expect(keyNotices([{ id: 'nova', expiresAt: EXPIRES }], E - 8 * DAY)).toEqual([]);
    expect(keyNotices([{ id: 'nova', expiresAt: EXPIRES }], E - 7 * DAY)).toEqual([{ key: `health:key:nova:${EXPIRES}:week`, title: 'Gateway key “nova” expires on 2026-11-26 (within a week)', body: keyFix('nova') }]);
    expect(keyNotices([{ id: 'nova', expiresAt: EXPIRES }], E - DAY)).toEqual([{ key: `health:key:nova:${EXPIRES}:day`, title: 'Gateway key “nova” expires on 2026-11-26 (within a day)', body: keyFix('nova') }]);
    expect(keyNotices([{ id: 'nova', expiresAt: EXPIRES }], E + HOUR)).toEqual([{ key: `health:key:nova:${EXPIRES}:lapsed`, title: 'Gateway key “nova” expired on 2026-11-26', body: keyFix('nova') }]);
    expect(keyNotices([{ id: 'nova', expiresAt: EXPIRES }], E + 8 * DAY)).toEqual([]);
  });
});

describe('the warning before a key lapses', () => {
  it('8 days: nothing; 7 days: one notice; 1 day: a second; lapsed: a third; never repeated', async () => {
    const c = chain();
    expect((await c.at(E - 8 * DAY))[0]).toMatchObject({ id: 'gateway-keys:nova', state: 'ok' });
    expect(c.said).toHaveLength(0);
    await c.at(E - 7 * DAY - MIN);
    expect(c.said).toHaveLength(0);

    // 7 days: the first
    expect((await c.at(E - 7 * DAY))[0]).toMatchObject({ state: 'warning', fix: keyFix('nova') });
    expect(c.said).toHaveLength(1);
    expect(c.said[0]).toMatchObject({ kind: 'health', title: 'Gateway key “nova” expires on 2026-11-26 (within a week)', body: keyFix('nova'), target: { kind: 'health' } });
    expect(c.center().pending().items.map((n) => n.id)).toEqual([c.said[0]!.id]);
    // looked at again and again through the week: nothing more
    for (const left of [7 * DAY, 7 * DAY - 5 * MIN, 6 * DAY, 4 * DAY, 2 * DAY, DAY + MIN]) await c.at(E - left);
    expect(c.said).toHaveLength(1);

    // 1 day: the second
    await c.at(E - DAY);
    expect(c.said).toHaveLength(2);
    expect(c.said[1]).toMatchObject({ kind: 'health', title: 'Gateway key “nova” expires on 2026-11-26 (within a day)', target: { kind: 'health' } });
    for (const left of [DAY, 20 * HOUR, HOUR, MIN]) await c.at(E - left);
    expect(c.said).toHaveLength(2);

    // lapsed: the third
    expect((await c.at(E))[0]).toMatchObject({ state: 'failing' });
    expect(c.said).toHaveLength(3);
    expect(c.said[2]).toMatchObject({ kind: 'health', title: 'Gateway key “nova” expired on 2026-11-26', body: keyFix('nova') });
    for (const after of [MIN, HOUR, DAY, 3 * DAY, 7 * DAY]) await c.at(E + after);
    expect(c.said).toHaveLength(3);
    // left for more than a week it counts as retired: fine again, and still nothing more is said
    expect((await c.at(E + 8 * DAY))[0]).toMatchObject({ state: 'ok' });
    await c.at(E + 30 * DAY);
    expect(c.said).toHaveLength(3);
    // every notice was one the desktop app and the page take
    for (const n of c.said) { expect(n.id).toMatch(/^ntc_[a-f0-9]{16}$/); expect(parseTarget(n.target)).toEqual({ kind: 'health' }); }
  });

  it('is said once across a restart of the service', async () => {
    const c = chain();
    await c.at(E - 3 * DAY);
    expect(c.said).toHaveLength(1);
    c.restartCenter();
    await c.at(E - 3 * DAY + HOUR);
    await c.at(E - 2 * DAY);
    expect(c.said).toHaveLength(1);
  });

  it('opens late: only the stage the key has reached is said, never the ones that passed', async () => {
    const c = chain();
    await c.at(E - 5 * HOUR); // the app was closed all week
    expect(c.said.map((n) => n.title)).toEqual(['Gateway key “nova” expires on 2026-11-26 (within a day)']);
    await c.at(E + 2 * DAY);
    expect(c.said).toHaveLength(2);
  });

  it('warns afresh about a rotated key, and about each client by itself', async () => {
    const c = chain([{ id: 'nova', expiresAt: EXPIRES }, { id: 'orion', expiresAt: new Date(E + 2 * DAY).toISOString() }]);
    await c.at(E - 7 * DAY);
    expect(c.said.map((n) => n.title)).toEqual(['Gateway key “nova” expires on 2026-11-26 (within a week)']);
    await c.at(E - 5 * DAY);
    expect(c.said.map((n) => n.title)).toEqual(['Gateway key “nova” expires on 2026-11-26 (within a week)', `Gateway key “orion” expires on ${dateOnly(new Date(E + 2 * DAY).toISOString())} (within a week)`]);
    // Nova's key is rotated for 30 days, as scripts/rotate-nova-key.mjs does: the same id, a new hash and expiry
    const rotated = new Date(E - 5 * DAY + 30 * DAY).toISOString();
    c.write([{ id: 'nova', expiresAt: rotated }, { id: 'orion', expiresAt: new Date(E + 2 * DAY).toISOString() }]);
    const rows = await c.at(E - 5 * DAY + MIN);
    expect(rows.find((r) => r.id === 'gateway-keys:nova')).toMatchObject({ state: 'ok' });
    expect(c.said).toHaveLength(2);
    await c.at(Date.parse(rotated) - 7 * DAY);
    expect(c.said.filter((n) => n.title.includes('“nova”')).map((n) => n.title)).toEqual(['Gateway key “nova” expires on 2026-11-26 (within a week)', `Gateway key “nova” expires on ${dateOnly(rotated)} (within a week)`]);
  });

  it('says nothing while health warnings are turned off, and does not save them up', async () => {
    const c = chain();
    expect(c.center().settings().health).toBe(true);
    c.center().update({ health: false });
    await c.at(E - 6 * DAY);
    expect(c.said).toHaveLength(0);
    expect(c.center().pending().items).toEqual([]);
    c.center().update({ health: true });
    await c.at(E - 6 * DAY + HOUR);
    expect(c.said).toHaveLength(0);
    // the next stage is said as usual
    await c.at(E - 12 * HOUR);
    expect(c.said).toHaveLength(1);
  });

  it('says nothing when the gateway is not publishing: an old status warns about nothing', async () => {
    const c = chain();
    await c.at(E - 20 * DAY);
    c.clock.now = E - 2 * DAY; // the gateway stopped 18 days ago; its last status is still on disk
    const rows = (await c.health.run('gateway-keys')).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: 'unknown' });
    expect(rows[0]!.sentence).toMatch(/^The gateway last shared when its assistants’ keys expire 18 days ago and isn’t sharing it now/);
    expect(c.said).toHaveLength(0);
    expect(GATEWAY_STATUS_FRESH_MS).toBeLessThan(15 * MIN);
  });
});

describe('no token, hash or key material', () => {
  it('reaches the health list, a notification, the notification file, the route or the gateway\'s own answer', async () => {
    const r = registryFixture([{ id: 'nova', expiresAt: new Date(Date.now() + 3 * DAY).toISOString() }, { id: 'orion', expiresAt: new Date(Date.now() - 2 * DAY).toISOString() }, { id: 'kepler', expiresAt: new Date(Date.now() + 20 * DAY).toISOString(), revoked: true }]);
    // the gateway's side: the one process that reads the registry publishes ids and dates
    const publisher = publishGatewayStatus({ file: r.statusFile, port: 4875, registry: () => r.credentials.read(), everyMs: 3_600_000 });
    publisher.stop();

    // the service's side, on a disposable app whose machine is this fixture's folder
    // (a home of its own, home-folder sweep 2026-12-02: defaultPlaces({}) is this PC's real home, whose agent configuration
    // files, ~/.gemini/settings.json among them, the run's agent detection read)
    const places = { ...hermeticMachine(tmpDir('aos-keys-home-')).places(), registryFile: r.file };
    const { ctx, app, config } = testApp({ health: { places: () => places, gatewayStatusFile: r.statusFile } });

    // from here on, every file the service opens or reads is seen
    const opened: string[] = [];
    const note = (file: unknown) => { if (typeof file === 'string') opened.push(path.resolve(file)); };
    const realOpen = fs.openSync, realRead = fs.readFileSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => { note(file); return (realOpen as (...a: unknown[]) => number)(file, ...rest); }) as typeof fs.openSync);
    vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => { note(file); return (realRead as (...a: unknown[]) => unknown)(file, ...rest); }) as typeof fs.readFileSync);

    const ran = await call(app, 'POST', '/api/system/health/run', {});
    expect(ran.status).toBe(200);
    const read = await call(app, 'GET', '/api/system/health');
    const keys = read.json.rows.filter((x: { check: string }) => x.check === 'gateway-keys');
    expect(keys.map((x: { id: string; state: string }) => [x.id, x.state])).toEqual([['gateway-keys:orion', 'failing'], ['gateway-keys:nova', 'warning']]);
    const pending = ctx.notifications.pending();
    expect(pending.items.map((n) => n.kind)).toEqual(['health', 'health']);
    const stateFile = fs.readFileSync(path.join(config.dataDir, 'notifications', 'state.json'), 'utf8');

    // the gateway's own answer, from the real tool in front of this app
    // with the service's delivery key, as the real gateway is set up (its reads carry it since security review H2)
    const backend = new Backend('http://127.0.0.1:4871', (url, init) => Promise.resolve(app.request(String(url), init as RequestInit)), 4000, path.join(config.dataDir, 'mcp', 'delivery.key'));
    const answer = await invoke(backend, 'get_system_status', {});
    expect(outputs.get_system_status.safeParse(answer).success).toBe(true);
    const tool = JSON.stringify(answer);
    expect(tool).toContain('gateway-keys:nova');

    vi.restoreAllMocks();
    // the service never opened the registry, nor any other file of the gateway's private folder but the published status
    const inFolder = opened.filter((f) => path.dirname(f).toLowerCase() === path.resolve(r.dir).toLowerCase());
    expect(new Set(inFolder)).toEqual(new Set([path.resolve(r.statusFile)]));
    expect(opened.some((f) => path.basename(f).toLowerCase() === 'clients.json')).toBe(false);

    const everything = [JSON.stringify(ran.json), JSON.stringify(read.json), JSON.stringify(pending), stateFile, tool, JSON.stringify(ctx.health.report())];
    for (const text of everything) {
      for (const secret of r.material()) expect(text).not.toContain(secret);
      for (const word of ['tokenHash', 'aos_mcp_', 'kepler']) expect(text).not.toContain(word);
      expect(text).not.toMatch(/[a-f0-9]{64}/);
      expect(text).not.toMatch(/[A-Za-z0-9_-]{43}/);
    }
    // and what is said is the id and the date
    expect(JSON.stringify(read.json)).toContain('The key of “nova” expires on');
    expect(pending.items.map((n) => n.title).sort()).toEqual([`Gateway key “nova” expires on ${dateOnly(new Date(Date.now() + 3 * DAY).toISOString())} (within a week)`, `Gateway key “orion” expired on ${dateOnly(new Date(Date.now() - 2 * DAY).toISOString())}`].sort());
  }, 60_000);

  it('does not get through a status file that was tampered with: the reader refuses it whole', async () => {
    const r = registryFixture(), hash = hashToken('aos_mcp_' + 'y'.repeat(43));
    fs.writeFileSync(r.statusFile, JSON.stringify({ version: 1, writtenAt: new Date().toISOString(), startedAt: new Date().toISOString(), pid: process.pid, port: 4875, contracts: contractStamp(), codeChanged: false, clients: [{ id: 'nova', expiresAt: EXPIRES, tokenHash: hash }], note: `Bearer aos_mcp_${'y'.repeat(43)}` }));
    const sources = { now: () => Date.now(), gatewayFiles: () => ({ port: 4875, setUp: true, status: readGatewayStatus(r.statusFile), contracts: contractStamp() }) } as unknown as HealthSources;
    const said: unknown[] = [];
    const health = new HealthService(healthChecks(sources, { notify: (due) => said.push(...due) }).filter((c) => c.id === 'gateway-keys'));
    const report = await health.run();
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({ state: 'unknown' });
    expect(report.rows[0]!.sentence).toMatch(/hasn’t shared when its assistants’ keys expire/);
    expect(JSON.stringify(report)).not.toContain(hash);
    expect(JSON.stringify(report)).not.toContain('y'.repeat(43));
    expect(said).toEqual([]);
  });

  it('a notice whose words carried a credential would be redacted before it is kept', () => {
    const dataDir = tmpDir('aos-keys-redact-'), center = new NotificationCenter(dataDir, {});
    const token = 'aos_mcp_' + 'z'.repeat(43), secret = 'sk-proj-' + 'Q'.repeat(40);
    const [n] = center.health([{ key: 'health:key:nova:x:week', title: `Gateway key “nova” api_key=${secret}`, body: `Authorization: Bearer ${token} and token=${secret}` }]);
    expect(JSON.stringify(n)).not.toContain(secret);
    expect(fs.readFileSync(path.join(dataDir, 'notifications', 'state.json'), 'utf8')).not.toContain(secret);
    // and a key that is not a health key is not taken at all
    expect(center.health([{ key: 'attention:x', title: 'x', body: 'y' }, { key: 'health:key with spaces', title: 'x', body: 'y' }])).toEqual([]);
  });
});

describe('the install\'s marker, as the health list reads it', () => {
  it('says why a marker is no longer believed, and answers "in progress" exactly as before', () => {
    const file = path.join(tmpDir('aos-marker-'), 'updating.json'), now = Date.parse('2026-11-10T12:00:00Z');
    const write = (began: number, expires: number, pid?: number) => fs.writeFileSync(file, JSON.stringify({ began: new Date(began).toISOString(), expires: new Date(expires).toISOString(), ...(pid ? { pid } : {}) }));
    expect(readUpdateMarker(file, now)).toBeUndefined();
    write(now - MIN, now + 30 * MIN, process.pid);
    expect(readUpdateMarker(file, now)).toEqual({ began: new Date(now - MIN).toISOString(), expires: new Date(now + 30 * MIN).toISOString(), fresh: true });
    expect(updateInProgress(file, now)).toBe(true);
    const stale: Array<[() => void, string]> = [
      [() => write(now - 40 * MIN, now - 9 * MIN, process.pid), 'it is past its expiry'],
      [() => write(now - 2 * HOUR, now + HOUR, process.pid), 'it is more than an hour old'],
      [() => write(now + 10 * MIN, now + HOUR, process.pid), 'it is dated in the future'],
      [() => write(now - MIN, now + 30 * MIN, 2 ** 22 + 12345), 'the command that wrote it is gone'],
    ];
    for (const [make, why] of stale) { make(); expect(readUpdateMarker(file, now)).toMatchObject({ fresh: false, why }); expect(updateInProgress(file, now)).toBe(false); }
    fs.writeFileSync(file, '{ not json');
    expect(readUpdateMarker(file, now)).toBeUndefined();
    expect(updateInProgress(file, now)).toBe(false);
  });
});

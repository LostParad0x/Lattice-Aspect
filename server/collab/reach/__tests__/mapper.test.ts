import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { addressKind } from '../addresses.js';
import { readFirewall, firewallScript, checkFirewall } from '../firewall.js';
import { parseRoutePrint } from '../gateway.js';
import { PortMapper, realMapperDeps, type ReachState } from '../mapper.js';
import { routerUrlAllowed } from '../upnp.js';
import { StandInRouter } from './standin-router.js';

/**
 * Package Z2: asking the router to forward the engine's port, against a stand-in router on loopback (PCP, NAT-PMP and
 * UPnP IGD 1 and 2). Caps: at most two stand-in routers at once in this file (one per test), each closed in afterEach;
 * every socket on 127.0.0.1; no multicast, no real gateway (the mapper is handed the stand-in's addresses), no PowerShell
 * (the firewall check is given its output). Each test has its own time limit.
 */

const routers: StandInRouter[] = [];
const mappers: PortMapper[] = [];
afterEach(async () => {
  for (const m of mappers.splice(0)) await m.stop().catch(() => undefined);
  for (const r of routers.splice(0)) await r.close();
});

async function router(config: Parameters<typeof StandInRouter.start>[0] = {}): Promise<StandInRouter> {
  const r = await StandInRouter.start(config);
  routers.push(r);
  return r;
}
function mapper(r: StandInRouter, extra: Parameters<StandInRouter['deps']>[0] = {}, seen: ReachState[] = []): PortMapper {
  const m = new PortMapper(r.deps(extra), (s) => seen.push(s));
  mappers.push(m);
  return m;
}
const until = async (check: () => boolean, ms: number) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 25)); } };

describe('addresses', () => {
  it('tells public, provider-shared, private and the rest apart', () => {
    expect(addressKind('203.0.113.7')).toBe('public');
    expect(addressKind('8.8.8.8')).toBe('public');
    expect(addressKind('100.64.1.2')).toBe('shared');
    expect(addressKind('100.64.255.1')).toBe('shared');
    expect(addressKind('100.128.0.1')).toBe('public');
    for (const a of ['10.1.2.3', '172.16.0.1', '172.31.9.9', '192.168.1.20']) expect(addressKind(a)).toBe('private');
    expect(addressKind('127.0.0.1')).toBe('loopback');
    expect(addressKind('169.254.3.4')).toBe('link-local');
    expect(addressKind('2a01:4f8::1')).toBe('public');
    expect(addressKind('fd12:3456::1')).toBe('private');
    expect(addressKind('fe80::1')).toBe('link-local');
    expect(addressKind('::1')).toBe('loopback');
    expect(addressKind('ff02::1')).toBe('other');
    expect(addressKind('not an address')).toBe('other');
  });

  it('reads the default route from route print and refuses a router address that is not on this network', () => {
    const out = 'IPv4 Route Table\r\nActive Routes:\r\nNetwork Destination        Netmask          Gateway       Interface  Metric\r\n          0.0.0.0          0.0.0.0      192.168.1.1   192.168.1.20     35\r\n          0.0.0.0          0.0.0.0      10.0.0.1      10.0.0.5     25\r\n';
    expect(parseRoutePrint(out)).toBe('10.0.0.1');
    expect(parseRoutePrint('nothing')).toBeNull();
    expect(routerUrlAllowed('http://192.168.1.1:5000/desc.xml')).not.toBeNull();
    for (const bad of ['http://127.0.0.1:4871/', 'http://8.8.8.8/x', 'http://router.local/x', 'https://192.168.1.1/x', 'http://u:p@192.168.1.1/x', 'file:///C:/x']) expect(routerUrlAllowed(bad), bad).toBeNull();
    expect(routerUrlAllowed('http://127.0.0.1:1/x', { allowLoopback: true })).not.toBeNull();
  });

  it('never builds the real network inside a test run', () => {
    expect(realMapperDeps()).toBeNull();
  });
});

describe('the port mapper against a stand-in router', () => {
  it('maps with PCP, learns the external address from the answer, renews before the lease ends and removes it on stop', { timeout: 20_000 }, async () => {
    const r = await router({ pcp: true, lifetimeCap: 2 });
    const seen: ReachState[] = [];
    const m = mapper(r, { leaseSeconds: 4 }, seen);
    const s = await m.start(41000);
    expect(s).toMatchObject({ state: 'mapped', protocol: 'pcp', port: 41000, external: { address: '203.0.113.7', port: 41000 }, lease: 2 });
    expect(r.mapping(41000)?.protocol).toBe('pcp');
    // the router keeps a mapping two seconds; the mapper renews at half, so it is still there after five
    await new Promise((res) => setTimeout(res, 5_000));
    expect(r.mapping(41000)).not.toBeNull();
    expect(r.requests.filter((q) => q.protocol === 'pcp' && q.op === 'map' && q.lifetime! > 0).length).toBeGreaterThanOrEqual(3);
    await m.stop();
    expect(r.mapping(41000)).toBeNull();
    expect(r.requests.at(-1)).toMatchObject({ protocol: 'pcp', lifetime: 0 });
    expect(m.state()).toEqual({ state: 'off' });
    expect(seen.map((x) => x.state)).toEqual(['trying', 'mapped', 'off']);
  });

  it('a lease left unrenewed ends by itself at the router', { timeout: 10_000 }, async () => {
    const r = await router({ pcp: true, lifetimeCap: 1 });
    const m = mapper(r, { leaseSeconds: 600 });
    await m.start(41001);
    expect(r.mapping(41001)).not.toBeNull();
    // from now on no renewal reaches the router (the app died, or this PC lost its link): the router's own lease, which
    // it set to one second, ends the forwarding with nobody asking
    r.config.pcp = false; r.config.natpmp = false;
    await until(() => r.mapping(41001) === null, 3_000);
  });

  it('falls back to NAT-PMP when the router answers PCP with "old version"', { timeout: 10_000 }, async () => {
    const r = await router({ pcp: false, natpmp: true });
    const m = mapper(r);
    expect(await m.start(41002)).toMatchObject({ state: 'mapped', protocol: 'nat-pmp', external: { address: '203.0.113.7' } });
    await m.stop();
    expect(r.mapping(41002)).toBeNull();
  });

  it('uses UPnP IGD 2 (AddAnyPortMapping) and opens an IPv6 pinhole, both removed on stop', { timeout: 10_000 }, async () => {
    const r = await router({ pcp: false, natpmp: false, upnp: 'v2', ipv6Firewall: true });
    const m = mapper(r);
    const s = await m.start(41003, ['2a01:4f8::20', 'fe80::1']);
    expect(s).toMatchObject({ state: 'mapped', protocol: 'upnp', external: { address: '203.0.113.7', port: 41003 }, ipv6: [{ address: '2a01:4f8::20', pinhole: true }] });
    expect(r.requests.some((q) => q.op === 'AddAnyPortMapping')).toBe(true);
    expect(r.pinholes.size).toBe(1);
    await m.stop();
    expect(r.mapping(41003)).toBeNull();
    expect(r.pinholes.size).toBe(0);
  });

  it('takes a permanent mapping from an IGD 1 router that accepts no lease, and deletes it on stop', { timeout: 10_000 }, async () => {
    const r = await router({ pcp: false, natpmp: false, upnp: 'v1', permanentOnly: true });
    const m = mapper(r);
    expect(await m.start(41004)).toMatchObject({ state: 'mapped', protocol: 'upnp', lease: 'permanent' });
    expect(r.requests.filter((q) => q.op === 'AddPortMapping').map((q) => q.lifetime)).toEqual([1200, 0]);
    await m.stop();
    expect(r.mapping(41004)).toBeNull();
  });

  it('says "refused" when every protocol says no, and "no-router" when nothing answers', { timeout: 15_000 }, async () => {
    const refusing = await router({ pcp: true, natpmp: true, upnp: 'v2', refuse: true });
    expect(await mapper(refusing).start(41005)).toMatchObject({ state: 'unavailable', reason: 'refused', external: null });
    expect(refusing.mappingCount).toBe(0);
    const silent = await router({ pcp: false, natpmp: false, upnp: false });
    const started = Date.now();
    expect(await mapper(silent).start(41006)).toMatchObject({ state: 'unavailable', reason: 'no-router' });
    // bounded: PCP and NAT-PMP each wait their short time, nothing longer
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('recognises a provider-shared address (100.64.0.0/10) and a router behind another router, and keeps no forwarding for either', { timeout: 10_000 }, async () => {
    const cgnat = await router({ external: '100.64.0.9' });
    expect(await mapper(cgnat).start(41007)).toMatchObject({ state: 'unavailable', reason: 'shared-address', external: '100.64.0.9' });
    expect(cgnat.mappingCount).toBe(0);
    const doubled = await router({ external: '192.168.0.2' });
    expect(await mapper(doubled).start(41008)).toMatchObject({ state: 'unavailable', reason: 'double-nat', external: '192.168.0.2' });
    expect(doubled.mappingCount).toBe(0);
  });

  it('maps again after the router forgets everything, and reports a changed external address', { timeout: 15_000 }, async () => {
    const r = await router({ pcp: true });
    const seen: ReachState[] = [];
    const m = mapper(r, { leaseSeconds: 2 }, seen);
    await m.start(41009);
    r.forgetAll();
    r.config.external = '198.51.100.40';
    await until(() => m.state().state === 'mapped' && (m.state() as { external: { address: string } }).external.address === '198.51.100.40', 6_000);
    expect(r.mapping(41009)).not.toBeNull();
    expect(seen.filter((s) => s.state === 'mapped').map((s) => (s as { external: { address: string } }).external.address)).toEqual(['203.0.113.7', '198.51.100.40']);
  });

  it('really forwards when the stand-in is asked to: a connection to the external port reaches the internal listener', { timeout: 10_000 }, async () => {
    const r = await router({ forward: true });
    const inner = net.createServer((s) => s.end('hello'));
    await new Promise<void>((res) => inner.listen(0, '127.0.0.1', res));
    try {
      const port = (inner.address() as net.AddressInfo).port;
      const s = await mapper(r).start(port);
      expect(s.state).toBe('mapped');
      const ext = (s as { external: { port: number } }).external.port;
      expect(ext).not.toBe(port);
      const got = await new Promise<string>((res, rej) => { const c = net.connect(ext, '127.0.0.1'); let b = ''; c.on('data', (d) => { b += d; }); c.on('end', () => res(b)); c.on('error', rej); });
      expect(got).toBe('hello');
    } finally { inner.close(); }
  });
});

describe('Windows Firewall, read only', () => {
  it('reads the profile, the firewall switch and this program\'s rules', async () => {
    expect(readFirewall('profile=Private\r\nenabled=True\r\nrule=Allow|Private, Domain\r\n')).toEqual({ state: 'allowed', profile: 'Private' });
    expect(readFirewall('profile=Public\r\nenabled=True\r\nrule=Allow|Private\r\n')).toEqual({ state: 'prompt', profile: 'Public' });
    expect(readFirewall('profile=Private\r\nenabled=True\r\nrule=Allow|Any\r\nrule=Block|Private\r\n')).toEqual({ state: 'blocked', profile: 'Private' });
    expect(readFirewall('profile=Private\r\nenabled=False\r\n')).toEqual({ state: 'off', profile: 'Private' });
    expect(readFirewall(null)).toEqual({ state: 'unknown', profile: null });
    expect(firewallScript("C:\\Program Files\\Lattice Aspect\\it's.exe")).toContain("'C:\\Program Files\\Lattice Aspect\\it''s.exe'");
    let ran = 0;
    expect(await checkFirewall('x', async () => { ran++; return 'profile=Private\nenabled=True\n'; }, 'linux')).toEqual({ state: 'unknown', profile: null });
    expect(ran).toBe(0);
    expect(await checkFirewall('x', async () => 'profile=Private\nenabled=True\n', 'win32')).toEqual({ state: 'prompt', profile: 'Private' });
  });
});

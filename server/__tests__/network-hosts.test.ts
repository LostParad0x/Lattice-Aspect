import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROOTS, callsIn, hostsIn, listed, scan, sourceFiles } from '../../scripts/network-scan.mjs';

/**
 * docs/NETWORK.md says everything the app can send over the network, and that it sends nothing about the user or the
 * install (upgrade plan 6.4, 2026-11-11). This keeps its two lists in step with the source: a new host written in the
 * code, or a new file that holds a call able to reach another machine, fails here until the list (and the table people
 * read above it) says what it is. A listed host or file the code no longer has fails too, so the list stays true.
 * What the scan cannot see (an address put together at run time, a new call in a file already listed, a program the app
 * starts) is said in docs/NETWORK.md, "What the check can and cannot see".
 */

const repo = path.resolve(__dirname, '../..');
const doc = fs.readFileSync(path.join(repo, 'docs', 'NETWORK.md'), 'utf8');
const found = scan(repo);
const list = listed(doc);
const sorted = (items: Iterable<string>) => [...items].sort();

describe('docs/NETWORK.md and the source', () => {
  it('lists every host written in the source, and no host the source no longer has', () => {
    const unlisted = sorted([...found.hosts.keys()].filter((h) => !list.hosts.has(h)));
    expect(unlisted, `Hosts in the code that docs/NETWORK.md does not list (add a row to its first table and the host to "The lists the check reads"): ${unlisted.map((h) => `${h} (${found.hosts.get(h)!.join(', ')})`).join('; ')}`).toEqual([]);
    expect(sorted([...list.hosts].filter((h) => !found.hosts.has(h))), 'Hosts docs/NETWORK.md lists that the code no longer has').toEqual([]);
  });

  it('lists every file that holds a call able to reach another machine, and no file that has none', () => {
    const unlisted = sorted([...found.callers.keys()].filter((f) => !list.files.has(f)));
    expect(unlisted, `Files with a network call that docs/NETWORK.md does not list: ${unlisted.map((f) => `${f} (${found.callers.get(f)!.join(', ')})`).join('; ')}`).toEqual([]);
    expect(sorted([...list.files].filter((f) => !found.callers.has(f))), 'Files docs/NETWORK.md lists that no longer hold a network call').toEqual([]);
  });

  it('could read every source folder', () => {
    expect(found.unreadable).toEqual([]);
  });

  it('reads the app\'s source and not its tests or documents', () => {
    const files = sourceFiles(repo);
    expect(files.length).toBeGreaterThan(300);
    expect(files).toEqual(expect.arrayContaining(['server/home/news.ts', 'desktop/updates.ts', 'client/src/voice/peer.ts', 'vendor/hermes-live-voice/dashboard/talk_vendor/talk_wire.py']));
    expect(files.filter((f) => /(^|\/)(__tests__|tests|node_modules)\/|\.test\.[a-z]+$|^docs\//.test(f))).toEqual([]);
  });
});

describe('the scan', () => {
  // each sample is put together here, so this file names no host of its own
  const at = (host: string, rest = '/x') => ['https:', '//', host, rest].join('');

  it('finds a host in an address, in a comment and in an escaped regular expression, and leaves loopback out', () => {
    expect(sorted(hostsIn(`const a = '${at('new.sample-host.net')}'; // see ${at('docs.sample-host.org', '/page')}`))).toEqual(['docs.sample-host.org', 'new.sample-host.net']);
    expect(sorted(hostsIn(String.raw`re.compile(r"https://auth\.sample-host\.org/device")`))).toEqual(['auth.sample-host.org']);
    expect(sorted(hostsIn(`fetch('http://127.0.0.1:4871/api'); new WebSocket('ws://localhost:9'); ${['wss:', '//', 'live.sample-host.net:443'].join('')}`))).toEqual(['live.sample-host.net']);
    expect(sorted(hostsIn('fetch(`https://${host}/x`)'))).toEqual([]);
    expect(sorted(hostsIn(String.raw`/^HTTPS:\/\/api\.docs\.net\//`))).toEqual(['api.docs.net']);
  });

  it('leaves out the names reserved for examples, and keeps addresses and names with no dot', () => {
    const named = ['example.com', 'api.example.com', 'example.net', 'docs.example', 'site.test', 'x.invalid', 'app.localhost'].map((h) => at(h)).join(' ');
    expect(sorted(hostsIn(named))).toEqual([]);
    expect(sorted(hostsIn(`${at('192.168.1.50:8080')} ${at('intranet')}`))).toEqual(['192.168.1.50', 'intranet']);
  });

  it('reads each list from the first cell of its rows, whatever the other cells name', () => {
    const doc = ['<!-- network-hosts -->', '| Host | Why |', '|---|---|', '| `192.168.1.50` | A server named in `bundle.json` |', '| `intranet` | A name with no dot |', '<!-- /network-hosts -->',
      '<!-- network-callers -->', '| File | What |', '|---|---|', '| `server/x.ts` | Reaches `api.docs.net` |', '<!-- /network-callers -->'].join('\r\n');
    const list = listed(doc);
    expect(sorted(list.hosts)).toEqual(['192.168.1.50', 'intranet']);
    expect(sorted(list.files)).toEqual(['server/x.ts']);
  });

  it('finds each kind of call it names, and not the word in prose', () => {
    expect(callsIn('const r = await fetch(url);')).toEqual(['fetch']);
    expect(callsIn('constructor(private fetcher: typeof fetch = fetch) {}')).toEqual(['fetch']);
    expect(callsIn('const call = deps.fetch ?? fetch;')).toEqual(['fetch']);
    expect(callsIn("note: 'Enforced for web fetch (each URL checked)'")).toEqual([]);
    expect(callsIn("import { request } from 'node:https';")).toEqual(['node-http']);
    expect(callsIn('const s = net.connect({ host, port });')).toEqual(['socket']);
    expect(callsIn('const sock = new WebSocket(url);')).toEqual(['websocket']);
    expect(callsIn('const pc = new RTCPeerConnection();')).toEqual(['webrtc']);
    expect(callsIn('await shell.openExternal(url);')).toEqual(['electron']);
    expect(callsIn("runGit(['clone', '--depth', '1', url, dest]);")).toEqual(['git']);
    expect(callsIn("runGit(top, ['push', '--no-follow-tags'], { timeoutMs });")).toEqual(['git']);
    expect(callsIn("execSync('git fetch origin');")).toEqual(['git']);
    expect(callsIn("const TOOLS = ['read', 'webFetch', 'fetch', 'askQuestion', 'push', 'clone'];")).toEqual([]);
    expect(callsIn('/** plain `git push` to the upstream */')).toEqual([]);
    expect(callsIn("import type { IncomingMessage } from 'node:http';")).toEqual([]);
    expect(callsIn("import http from 'node:http';")).toEqual(['node-http']);
    expect(callsIn('const xhr = new XMLHttpRequest();')).toEqual(['web']);
    expect(callsIn('const r = await net.fetch(url);')).toEqual(['electron']);
    expect(callsIn("execFileSync('gh', ['release', 'create', tag]);")).toEqual(['program']);
    expect(callsIn('  & winget install --id Git.Git')).toEqual(['install']);
    expect(callsIn("console.error('run npm install first')")).toEqual([]);
    expect(callsIn('import websockets\n')).toEqual(['python']);
    expect(callsIn('Invoke-RestMethod -Uri $u')).toEqual(['powershell']);
  });

  // Shared projects (2026-11-22, docs/collab/ARCHITECTURE.md decisions 11 and 12): the peer-to-peer surface, declared in
  // docs/NETWORK.md before any of it is opened, so the first file that holds it fails here until it is listed
  it('finds a libp2p import, a UDP socket and a multiaddr in a string, and not a type-only import or the words in prose', () => {
    expect(callsIn("import { createLibp2p } from 'libp2p';")).toEqual(['libp2p']);
    expect(callsIn("import { tcp } from '@libp2p/tcp';")).toEqual(['libp2p']);
    expect(callsIn("import { circuitRelayTransport } from '@libp2p/circuit-relay-v2';")).toEqual(['libp2p']);
    expect(callsIn("const { mdns } = await import('@libp2p/mdns');")).toEqual(['libp2p']);
    expect(callsIn("import { identify } from '@libp2p/identify/dist/src/index.js';")).toEqual(['libp2p']);
    // Keys, ids and types cannot open a connection, so they are not network calls.
    expect(callsIn("import { peerIdFromString } from '@libp2p/peer-id/dist/src/index.js';")).toEqual([]);
    expect(callsIn("import { generateKeyPair } from '@libp2p/crypto/keys';")).toEqual([]);
    expect(callsIn("import { peerIdFromPrivateKey } from '@libp2p/peer-id';")).toEqual([]);
    expect(callsIn("import type { Libp2p } from 'libp2p';")).toEqual([]);
    expect(callsIn("import type { PeerId } from '@libp2p/interface';")).toEqual([]);
    expect(callsIn("import dgram from 'node:dgram';")).toEqual(['udp']);
    expect(callsIn("const dgram = require('dgram');")).toEqual(['udp']);
    expect(callsIn("import type { Socket } from 'node:dgram';")).toEqual([]);
    expect(callsIn("const listen = ['/ip4/0.0.0.0/tcp/0'];")).toEqual(['multiaddr']);
    expect(callsIn('const addr = `/ip6/${host}/tcp/${port}/ws`;')).toEqual(['multiaddr']);
    expect(callsIn("const via = `${relay}/p2p-circuit`;")).toEqual(['multiaddr']);
    expect(callsIn("const relay = '/dns4/relay.sample-host.net/tcp/443/wss';")).toEqual(['multiaddr']);
    expect(callsIn('// it listens on /ip4/0.0.0.0 only once a person shares')).toEqual([]);
    expect(callsIn('const words = "the libp2p relay and mDNS";')).toEqual([]);
    // a bare import for its side effects brings the code in too
    expect(callsIn("import '@libp2p/tcp';")).toEqual(['libp2p']);
    expect(callsIn("  import 'libp2p';\n")).toEqual(['libp2p']);
    expect(callsIn("import 'node:dgram';")).toEqual(['udp']);
    expect(callsIn("import '@libp2p/crypto';")).toEqual([]);
  });

  it('reads services/ (the relay lives there), and skips a root that does not exist yet instead of failing', () => {
    expect(ROOTS).toContain('services');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-scan-'));
    try {
      // a checkout with no services/ yet: nothing found, nothing unreadable
      fs.mkdirSync(path.join(root, 'server'), { recursive: true });
      fs.writeFileSync(path.join(root, 'server', 'quiet.ts'), 'export const x = 1;\n');
      expect(scan(root)).toEqual({ hosts: new Map(), callers: new Map(), unreadable: [] });
      // once the relay's code is there, its file is a caller the list must name
      fs.mkdirSync(path.join(root, 'services', 'collab-relay', 'src'), { recursive: true });
      fs.writeFileSync(path.join(root, 'services', 'collab-relay', 'src', 'relay.ts'), "import '@libp2p/websockets';\nexport const listen = ['/ip4/0.0.0.0/tcp/443/ws'];\n");
      fs.mkdirSync(path.join(root, 'services', 'collab-relay', 'node_modules', 'x'), { recursive: true });
      fs.writeFileSync(path.join(root, 'services', 'collab-relay', 'node_modules', 'x', 'index.js'), "import '@libp2p/tcp';\n");
      const found = scan(root);
      expect([...found.callers]).toEqual([['services/collab-relay/src/relay.ts', ['libp2p', 'multiaddr']]]);
      expect(found.unreadable).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads the host of a multiaddr as a host, and leaves out loopback and the addresses that name every interface', () => {
    const named = (s: string) => sorted(hostsIn(s));
    expect(named(`const relay = '/dns4/${['relay', 'sample-host', 'net'].join('.')}/tcp/443/wss/p2p-circuit';`)).toEqual(['relay.sample-host.net']);
    expect(named("const peer = '/ip4/192.168.1.50/tcp/4001';")).toEqual(['192.168.1.50']);
    expect(named("const peer = '/ip6/fd00::5/tcp/4001';")).toEqual(['[fd00::5]']);
    expect(named("const a = ['/ip4/127.0.0.1/tcp/0', '/ip6/::1/tcp/0', '/ip4/0.0.0.0/tcp/0', '/ip6/::/tcp/0', '/dns4/localhost/tcp/1'];")).toEqual([]);
    expect(named("const a = '/dnsaddr/bootstrap.example.com';")).toEqual([]);
  });
});

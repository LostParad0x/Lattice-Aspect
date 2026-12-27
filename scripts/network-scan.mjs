// What in the source can reach the network (upgrade plan 6.4, 2026-11-11). docs/NETWORK.md is the list people read;
// this is the scan that keeps it honest from the code's side, and server/__tests__/network-hosts.test.ts compares the two.
//
//   node scripts/network-scan.mjs          prints every host and every file the scan finds, and whether NETWORK.md has it
//
// (No #! line: a test imports this file, and Vitest does not strip a #! line that ends in CRLF.)
//
// It reads the app's own source: server/, desktop/, client/src/, client/public/, shared/, scripts/, share/, vendor/ and
// services/ (programs that run beside the app, such as the relay), never a test (a __tests__, tests or test folder, a .test. file, a Python test_ file), never docs/ and never node_modules.
// It finds two things:
//   1. Hosts: every host in an http, https, ws or wss address written in the code, comments included. Loopback
//      (127.0.0.1, localhost, [::1]) and the names reserved for examples (example.com, .org and .net, and anything under
//      .example, .test, .invalid or .localhost) are left out: neither can be another machine on the internet. A host that
//      is only a link is listed too, as such.
//      A peer address written as a multiaddr (/ip4/<address>/..., /ip6/..., /dns4/<name>/..., /dns6/, /dns/, /dnsaddr/,
//      Shared projects, 2026-11-22) counts as a host the same way; an address that names every interface (0.0.0.0, ::)
//      is no machine to contact, and is caught as a caller below instead.
//   2. Callers: every file that holds a call able to reach another machine (CALLS below): the global fetch, Node's http
//      and https modules, a raw socket, a WebSocket, a WebRTC peer, the page's other web calls, Electron's page loads,
//      external links, network calls and updater, a git command that talks to a remote, a program that does (gh, curl,
//      npm, npx), an install command, Python's or PowerShell's web calls, and (Shared projects, 2026-11-22) a libp2p
//      import, a UDP socket (node:dgram, which mDNS uses) and a multiaddr written in a string.
// What it cannot catch: an address put together at run time (a host read from a setting or held in a variable), a new
// call inside a file that is already listed, a child process (an agent's CLI, git, Hermes) reaching the network by
// itself, and a dependency's own calls. docs/NETWORK.md says what is known about those.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// services/ holds programs that run beside the app (Shared projects' relay and rendezvous service, services/collab-relay/,
// 2026-11-22). A root that does not exist yet is skipped without a word (sourceFiles); one that cannot be read fails.
export const ROOTS = ['server', 'desktop', 'client/src', 'client/public', 'shared', 'scripts', 'share', 'vendor', 'services'];
const SOURCE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|py|ps1|html)$/i;
const SKIP_DIRS = new Set(['node_modules', '__tests__', 'tests', 'test', '__pycache__', 'dist', 'app-dist']);
const isTest = (name) => /\.test\.[a-z]+$/i.test(name) || /^test_.*\.py$/i.test(name);
/** This file: its patterns would match themselves. */
const SELF = 'scripts/network-scan.mjs';
export const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
/** Names reserved for examples and tests (RFC 2606 and 6761): never another machine on the internet. */
const RESERVED = /(?:^|\.)(?:example\.(?:com|net|org)|example|test|invalid|localhost)$/;

/** Calls that can reach another machine, each with the words the report uses for it. */
export const CALLS = [
  { id: 'fetch', what: 'the global fetch', re: /(?<![.\w])fetch\(|(?:=|\?\?)\s*fetch\b(?!\()|\b(?:globalThis|window)\.fetch\b/ },
  // a type-only import brings no code with it
  { id: 'node-http', what: "Node's http or https module", re: /^(?!\s*import\s+type\b).*\bfrom\s+['"]node:https?['"]|\brequire\(\s*['"](?:node:)?https?['"]\s*\)|\bhttps?\.(?:request|get)\s*\(/m },
  { id: 'socket', what: 'a raw socket', re: /\b(?:net|tls)\.(?:connect|createConnection)\s*\(/ },
  { id: 'websocket', what: 'a WebSocket', re: /\bnew\s+WebSocket\s*\(/ },
  { id: 'webrtc', what: 'a WebRTC peer', re: /\bnew\s+RTCPeerConnection\s*\(/ },
  { id: 'web', what: "the page's other web calls", re: /\bnew\s+(?:XMLHttpRequest|EventSource)\b|\bsendBeacon\s*\(/ },
  { id: 'electron', what: "Electron's page load, external link, download, network call or updater", re: /\.loadURL\s*\(|\bopenExternal\s*\(|\.downloadURL\s*\(|\bnet\.(?:fetch|request)\s*\(|['"]electron-updater['"]/ },
  // the verb followed by an option, as an argument list has it ('clone', '--depth'), or a quoted command line naming it:
  // a bare 'fetch' or 'push' in a list of words (a tool's name, say) is not a git call, nor is `git push` in a comment
  { id: 'git', what: 'a git command that talks to a remote', re: /['"](?:clone|push|pull|fetch|ls-remote)['"]\s*,\s*['"`]-|['"]git\s+(?:clone|push|pull|fetch|ls-remote)\b/ },
  { id: 'program', what: 'a program that talks to the network (gh, curl, npm, npx)', re: /\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*['"](?:gh|curl|wget|npm|npx)(?:\.cmd)?['"]/ },
  { id: 'install', what: 'an install command', re: /^\s*&?\s*(?:winget|npm(?:\.cmd)?)\s+(?:install|ci)\b/im },
  { id: 'python', what: "Python's web calls", re: /\burllib\.request\b|^\s*import\s+(?:requests|httpx|aiohttp|websockets?)\b|^\s*from\s+(?:requests|httpx|aiohttp|websockets?)\b/m },
  { id: 'powershell', what: "PowerShell's web calls", re: /\bInvoke-(?:WebRequest|RestMethod)\b|Net\.WebClient|Start-BitsTransfer/i },
  // Shared projects (2026-11-22): the peer-to-peer stack. Any value import of libp2p or an @libp2p/* package counts, so a
  // file that holds a node, a transport, mDNS or the relay is listed; a type-only import brings no code with it
  // Not @libp2p/crypto, @libp2p/peer-id or @libp2p/interface: keys, ids and types, with nothing in them that can open a
  // connection (the identity code signs with them and must not be listed as reaching another machine). A bare import
  // for its side effects (`import '@libp2p/tcp';`) counts as well.
  { id: 'libp2p', what: 'libp2p (a peer listener, a dial to a peer, mDNS or the relay)', re: /^(?!\s*import\s+type\b).*\bfrom\s+['"](?:libp2p|@libp2p\/(?!(?:crypto|peer-id|interface)['"/])[\w.-]+)(?:\/[\w./-]*)?['"]|\b(?:import|require)\(\s*['"](?:libp2p|@libp2p\/(?!(?:crypto|peer-id|interface)['"/])[\w.-]+)(?:\/[\w./-]*)?['"]\s*\)|^\s*import\s+['"](?:libp2p|@libp2p\/(?!(?:crypto|peer-id|interface)['"/])[\w.-]+)(?:\/[\w./-]*)?['"]/m },
  { id: 'udp', what: 'a UDP socket (node:dgram, as mDNS uses)', re: /^(?!\s*import\s+type\b).*\bfrom\s+['"](?:node:)?dgram['"]|\b(?:import|require)\(\s*['"](?:node:)?dgram['"]\s*\)|^\s*import\s+['"](?:node:)?dgram['"]/m },
  // a peer address written in a string: '/ip4/…', a template that builds one, or a relay's '/p2p-circuit'; a multiaddr in
  // prose (no quote before it) is not one
  { id: 'multiaddr', what: 'a peer address (a multiaddr)', re: /['"`][^'"`\n]*\/(?:ip4|ip6|dns|dns4|dns6|dnsaddr)\/|['"`][^'"`\n]*\/p2p-circuit\b/ },
];

/** Multiaddr protocols that name a host, and the addresses that name every interface rather than a machine. */
const MULTIADDR_HOST = /\/(ip4|ip6|dns|dns4|dns6|dnsaddr)\/([A-Za-z0-9.:-]+)/g;
const EVERY_INTERFACE = new Set(['0.0.0.0', '::', '[::]']);

/**
 * Every source file the scan reads, as a path relative to the repository with forward slashes. A folder it cannot read
 * is added to `unreadable`, so the check fails instead of missing what is in it.
 */
export function sourceFiles(root = repo, unreadable = []) {
  const out = [];
  const walk = (rel, top) => {
    let entries;
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch (error) { if (!(top && error.code === 'ENOENT')) unreadable.push(rel); return; }
    for (const e of entries) {
      const child = `${rel}/${e.name}`;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(child, false); }
      else if (e.isFile() && SOURCE.test(e.name) && !isTest(e.name) && child !== SELF) out.push(child);
    }
  };
  for (const r of ROOTS) walk(r, true);
  return out.sort();
}

/**
 * The hosts written in one text, lower case, loopback and reserved example names left out. A regular expression's
 * escaped dot and slash count as a dot and a slash; the scheme is read in any letter case.
 */
export function hostsIn(text) {
  const found = new Set();
  const plain = text.replace(/\\\./g, '.').replace(/\\\//g, '/');
  for (const m of plain.matchAll(/\b(?:https?|wss?):\/\/(\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*)/gi)) {
    const host = m[1].toLowerCase();
    if (!LOOPBACK.has(host) && !RESERVED.test(host)) found.add(host);
  }
  // a multiaddr's host (Shared projects, 2026-11-22): an IPv6 address is written in brackets, as the lists above name it
  for (const m of plain.matchAll(MULTIADDR_HOST)) {
    const raw = m[2].toLowerCase();
    const host = m[1] === 'ip6' ? `[${raw}]` : raw;
    if (!LOOPBACK.has(host) && !RESERVED.test(host) && !EVERY_INTERFACE.has(host) && !EVERY_INTERFACE.has(raw)) found.add(host);
  }
  return found;
}

/** Which of CALLS one text holds. */
export const callsIn = (text) => CALLS.filter((c) => c.re.test(text)).map((c) => c.id);

/** The whole scan: each host with the files that name it, each file that holds a call with its calls, and folders it could not read. */
export function scan(root = repo) {
  const hosts = new Map(), callers = new Map(), unreadable = [];
  for (const file of sourceFiles(root, unreadable)) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    for (const h of hostsIn(text)) hosts.set(h, [...(hosts.get(h) ?? []), file]);
    const calls = callsIn(text);
    if (calls.length) callers.set(file, calls);
  }
  return { hosts, callers, unreadable };
}

/** The text between <!-- name --> and <!-- /name --> in docs/NETWORK.md. */
export function listSection(doc, name) {
  const start = doc.indexOf(`<!-- ${name} -->`), end = doc.indexOf(`<!-- /${name} -->`);
  return start < 0 || end < start ? '' : doc.slice(start, end);
}

/** The backticked first cell of each table row in a section: what the row is about, whatever the other cells name. */
const firstCells = (section) => [...section.matchAll(/^\|\s*`([^`]+)`\s*\|/gm)].map((m) => m[1].trim());

/** What docs/NETWORK.md lists: the hosts and the files, each the first cell of a row in its section. */
export function listed(doc) {
  const hosts = new Set(firstCells(listSection(doc, 'network-hosts')).map((h) => h.toLowerCase()));
  const files = new Set(firstCells(listSection(doc, 'network-callers')));
  return { hosts, files };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { hosts, callers, unreadable } = scan();
  let doc = '';
  try { doc = fs.readFileSync(path.join(repo, 'docs', 'NETWORK.md'), 'utf8'); } catch { /* no list yet */ }
  const list = listed(doc);
  console.log(`Hosts written in the source (${hosts.size}):`);
  for (const [h, files] of [...hosts].sort((a, b) => a[0].localeCompare(b[0]))) console.log(`  ${list.hosts.has(h) ? '   ' : 'NEW'} ${h}  (${files.slice(0, 3).join(', ')}${files.length > 3 ? `, ${files.length - 3} more` : ''})`);
  console.log(`\nFiles that hold a call able to reach another machine (${callers.size}):`);
  for (const [f, calls] of callers) console.log(`  ${list.files.has(f) ? '   ' : 'NEW'} ${f}  (${calls.join(', ')})`);
  const gone = [...[...list.hosts].filter((h) => !hosts.has(h)), ...[...list.files].filter((f) => !callers.has(f))];
  if (gone.length) console.log(`\nListed in docs/NETWORK.md, no longer found: ${gone.join(', ')}`);
  if (unreadable.length) console.log(`\nFolders the scan could not read: ${unreadable.join(', ')}`);
}

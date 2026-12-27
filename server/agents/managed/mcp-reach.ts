import net from 'node:net';

/**
 * Whether anything is listening at a local MCP server's address (mcp-reach package, 2026-11-13).
 *
 * What it is for: the owner’s managed Codex turns waited about twenty seconds before his message was submitted. One of his
 * Codex MCP servers, fusion_360, is an http server at 127.0.0.1:27182 whose desktop program was closed. Codex 0.167.0 makes
 * four requests to such a server when it starts it (an OAuth metadata look, then the initialize request three times, 250 ms
 * and 1 s apart: rmcp-client's streamable_http_retry.rs), and on Windows each refused connection from Codex takes about
 * two seconds to be seen (Windows sends the SYN again after the refusal; measured on his PC 2026-11-13: .NET's connect 2.05
 * s, Codex's own requests 2.05 s each), so each start of that server costs about 9.5 s. Codex starts every enabled server
 * afresh for each listing of their status, and the adapter asks for two before input (one before the thread, one for it):
 * about 19 s a turn (an isolated, offline Codex 0.167.0 on his PC: 9.52 s and 9.49 s, and 0.03 s with the server off).
 *
 * So before a turn each http or sse server the turn would start whose address is a loopback one is asked once with a TCP
 * connect. Node sees a refusal on loopback at once (libuv sends no second SYN there: 2 ms on the same PC). A refusal means
 * nothing is listening, and the server is left out of that turn the way its runtime leaves a server out (service.ts
 * turnReach); the next turn asks again. Only a refusal counts: an accepted connection, one that does not answer in time,
 * any other error, a remote server and a local command are all left exactly as they are.
 *
 * Bounded: each connect ends after REACH_LIMIT_MS, at most REACH_AT_ONCE run at once, a whole look ends after
 * REACH_TOTAL_MS (an address still unanswered then counts as not known, so it is left as it is), and an answer is kept for
 * REACH_KEPT_MS so that agents starting together ask once. A connect is closed as soon as it is answered, nothing is sent
 * on it, and it never holds the service open. Nothing is started and nothing is written.
 */
export const REACH_LIMIT_MS = 400;
export const REACH_AT_ONCE = 4;
export const REACH_TOTAL_MS = 1_500;
export const REACH_KEPT_MS = 5_000;
/** At most this many addresses are kept at once (the oldest let go first). */
const KEPT_MAX = 64;

/** A server a turn would start: its name and its address as the owner's configuration lists it (a URL as shown). */
export interface McpReachTarget { name: string; endpoint: string }
/** A server nothing is listening at: its name and its address as shown (never credentials, a query or a key-like part). */
export interface McpUnreachable { name: string; endpoint: string }

type Answer = 'refused' | 'listening' | 'unknown';
/** One address's answer: refused, accepted, or anything else; 'absent' is an IPv6 loopback this PC does not have. */
type Knock = (host: string, port: number, limitMs: number) => Promise<Answer | 'absent'>;

/** The loopback addresses a URL names, or undefined for one that is not http(s) on a loopback host. localhost is both
 * 127.0.0.1 and ::1: a runtime tries each, so nothing is listening only when neither answers. */
export function loopbackAddress(endpoint: string): { hosts: string[]; port: number } | undefined {
  let u: URL;
  try { u = new URL(endpoint); } catch { return undefined; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  if (host === 'localhost') return { hosts: ['127.0.0.1', '::1'], port };
  if (net.isIPv4(host) && host.startsWith('127.')) return { hosts: [host], port };
  // URL writes an IPv6 address in its shortest form, so the loopback is always ::1 here
  if (host === '::1') return { hosts: ['::1'], port };
  return undefined;
}

/** One TCP connect, ended at its limit; nothing is written on it. */
const knock: Knock = (host, port, limitMs) => new Promise((resolve) => {
  let settled = false;
  const socket = net.connect({ host, port, family: net.isIPv6(host) ? 6 : 4 });
  const done = (answer: Answer | 'absent') => { if (settled) return; settled = true; clearTimeout(timer); socket.destroy(); resolve(answer); };
  const timer = setTimeout(() => done('unknown'), limitMs);
  timer.unref?.(); socket.unref();
  socket.once('connect', () => done('listening'));
  // a PC without an IPv6 loopback cannot have a server listening there, nor a runtime reaching one there
  socket.once('error', (error: NodeJS.ErrnoException) => done(error.code === 'ECONNREFUSED' ? 'refused' : host === '::1' && ['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'ENETUNREACH'].includes(error.code ?? '') ? 'absent' : 'unknown'));
});

/** The connects running now across the service, and those waiting for a turn (REACH_AT_ONCE). */
let running = 0;
const waiting: Array<() => void> = [];
async function turnOf<T>(work: () => Promise<T>): Promise<T> {
  // a connect that ends hands its place to the next one waiting, so never more than REACH_AT_ONCE run
  if (running >= REACH_AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve)); else running++;
  try { return await work(); } finally { const next = waiting.shift(); if (next) next(); else running--; }
}

const kept = new Map<string, { at: number; answer: Promise<Answer> }>();
/** Forgets every kept answer (tests). */
export function forgetReach(): void { kept.clear(); }

/** One address's answer, kept REACH_KEPT_MS (a look still running is shared). */
function answerFor(address: { hosts: string[]; port: number }, via: Knock): Promise<Answer> {
  const key = `${address.hosts.join(',')}|${address.port}`, hit = kept.get(key);
  if (hit && Date.now() - hit.at < REACH_KEPT_MS) return hit.answer;
  const answer = Promise.all(address.hosts.map((host) => turnOf(() => via(host, address.port, REACH_LIMIT_MS)).catch(() => 'unknown' as const)))
    .then((each): Answer => (each.includes('listening') ? 'listening' : each.includes('refused') && each.every((a) => a === 'refused' || a === 'absent') ? 'refused' : 'unknown'));
  kept.delete(key); kept.set(key, { at: Date.now(), answer });
  if (kept.size > KEPT_MAX) kept.delete(kept.keys().next().value!);
  return answer;
}

/**
 * What a turn's runtime does with the servers nothing is listening at (service.ts turnReach): 'left-out', left out of the
 * turn the way that runtime leaves a server out (Claude, Codex, Local · Hermes and Local · Strata), or 'said', only said in
 * the turn's activity, because the runtime starts the servers of its own files and gives Agentic OS no way to leave one out
 * for one turn (Gemini through agy, Grok, Cursor).
 */
export interface TurnReach { how: 'left-out' | 'said'; servers: McpUnreachable[] }
const and = (words: string[]) => (words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words[0] ?? '');
/** The turn's one activity line about them, in plain words. runtime: its name as the app shows it. */
export function reachLine(r: TurnReach, runtime: string): string {
  const many = r.servers.length > 1, names = and(r.servers.map((s) => s.name)), where = r.servers.map((s) => s.endpoint).join('; '), it = many ? 'them' : 'it';
  if (r.how === 'left-out') return `${names} ${many ? 'are' : 'is'} left out of this turn: nothing is listening at ${many ? 'their local addresses' : 'its local address'} (${where}). The turn runs without ${it}, and ${many ? 'they are' : 'it is'} tried again on the next turn.`;
  return `Nothing is listening at the local address of ${names} (${where}). ${runtime} starts the MCP servers of its own configuration itself, so Lattice Aspect cannot leave ${it} out of this turn, and ${runtime} may wait for ${it} as it starts; switching ${it} off in ${runtime}'s own configuration while the program that serves ${it} is closed avoids that.`;
}

/**
 * The targets nothing is listening at, in the order given: each one's address asked (or its kept answer used), all within
 * REACH_TOTAL_MS. A target that is not on a loopback address, or whose answer is not a refusal, is not among them. Never
 * throws. via: tests only.
 */
export async function unreachable(targets: readonly McpReachTarget[], via: Knock = knock): Promise<McpUnreachable[]> {
  const asked = targets.map((t) => ({ t, address: loopbackAddress(t.endpoint) })).filter((x): x is { t: McpReachTarget; address: { hosts: string[]; port: number } } => !!x.address);
  if (!asked.length) return [];
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), REACH_TOTAL_MS); timer.unref?.(); });
  try {
    const answers = await Promise.all(asked.map(({ address }) => Promise.race([answerFor(address, via), late]).catch(() => 'unknown' as const)));
    return asked.filter((_, i) => answers[i] === 'refused').map(({ t }) => ({ name: t.name, endpoint: t.endpoint }));
  } finally { clearTimeout(timer); }
}

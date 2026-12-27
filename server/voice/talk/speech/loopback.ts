import { coded } from '../../../lib/http.js';

/**
 * The one way a speech engine reaches its server (2026-11-17, package B1): a local speech server on this PC, at an http
 * address on a loopback host (AGENTS.md rule 6; docs/NETWORK.md, the file list). An address that is anything else is
 * refused before a request is made, and `localhost` is sent to 127.0.0.1 so no name lookup can lead elsewhere. No
 * redirect is followed: a speech server has no reason to send one, and following it could leave the PC.
 */

const HOSTS: Record<string, string> = { '127.0.0.1': '127.0.0.1', localhost: '127.0.0.1', '[::1]': '[::1]' };

/** Why `raw` cannot be a speech server's address, in plain words, or null when it can. `what` names the server. */
export function loopbackProblem(raw: unknown, what: string): string | null {
  return parseLoopback(raw, what).problem ?? null;
}

/** The base address (scheme, loopback host and port, no trailing slash) to send requests to, or a plain refusal. */
export function parseLoopback(raw: unknown, what: string): { base: string; problem?: undefined } | { base?: undefined; problem: string } {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return { problem: `No address is set for ${what}.` };
  let u: URL;
  try { u = new URL(text); } catch { return { problem: `${what}'s address is not an address: use http://127.0.0.1:<port>.` }; }
  const host = HOSTS[u.hostname];
  if (u.protocol !== 'http:' || !host) return { problem: `${what} must be on this PC: http://127.0.0.1:<port>. ${u.protocol === 'http:' ? `"${u.hostname}" is not this PC.` : 'Only http on this PC is used.'}` };
  if (u.username || u.password) return { problem: `${what}'s address may not carry a user name or password.` };
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash) return { problem: `${what}'s address is the server alone, with no path: http://127.0.0.1:<port>.` };
  return { base: `http://${host}${u.port ? `:${u.port}` : ''}` };
}

/** The base address, or a thrown refusal (code BAD_REQUEST) in plain words. Engines call it in their constructors. */
export function loopbackBase(raw: unknown, what: string): string {
  const r = parseLoopback(raw, what);
  if (r.problem !== undefined) throw coded(r.problem, 'BAD_REQUEST');
  return r.base;
}

/**
 * One request to a speech server at `base` (already checked by loopbackBase). `limitMs` ends it if it runs longer; the
 * caller's signal ends it at once. Throws only for a failure to reach the server; an answer of any status is returned.
 */
export async function speechRequest(base: string, path: string, init: { method?: 'GET' | 'POST'; json?: unknown; signal?: AbortSignal; limitMs: number }): Promise<Response> {
  if (!/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(base) || !path.startsWith('/')) throw coded('A speech server is only reached on this PC.', 'BAD_REQUEST');
  const signals = [AbortSignal.timeout(init.limitMs), ...(init.signal ? [init.signal] : [])];
  return fetch(`${base}${path}`, {
    method: init.method ?? 'GET',
    redirect: 'manual',
    signal: AbortSignal.any(signals),
    ...(init.json === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(init.json) }),
  });
}

/** A server's error answer in plain words: OpenAI's `{"error":{"message"}}` shape when it has one, else its text, cut short. */
export async function errorText(res: Response): Promise<string> {
  const raw = await res.text().catch(() => '');
  let message = '';
  try {
    const j = JSON.parse(raw) as { error?: { message?: unknown } | string; detail?: unknown; message?: unknown };
    const m = typeof j.error === 'string' ? j.error : j.error?.message ?? (typeof j.detail === 'string' ? j.detail : j.message);
    if (typeof m === 'string') message = m;
  } catch { /* not JSON: its text */ }
  const words = (message || raw).replace(/\s+/g, ' ').trim().slice(0, 240);
  return words ? `HTTP ${res.status}: ${words}` : `HTTP ${res.status}`;
}

/** Why a request could not reach the server, in plain words: a time limit, or nothing answering at the address. */
export function reachText(e: unknown, what: string, base: string, limitMs: number): string {
  const name = (e as { name?: string } | undefined)?.name;
  if (name === 'TimeoutError') return `${what} at ${base} gave no answer within ${Math.round(limitMs / 1000)} s.`;
  return `${what} is not answering at ${base}.`;
}

/** Splits a byte stream into whole 16-bit samples: an odd byte is kept for the next piece. */
export class SampleCarry {
  private carry: Buffer | null = null;

  take(part: Uint8Array): Buffer {
    let buf = Buffer.from(part.buffer, part.byteOffset, part.byteLength);
    if (this.carry) { buf = Buffer.concat([this.carry, buf]); this.carry = null; }
    if (buf.length % 2) { this.carry = Buffer.from(buf.subarray(buf.length - 1)); buf = buf.subarray(0, buf.length - 1); }
    return buf;
  }
}

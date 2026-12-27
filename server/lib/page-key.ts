import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * What marks a request on the local listener as coming from the app's own page (2026-11-01; docs/INTEGRATIONS.md, "The
 * page key"): an HttpOnly cookie holding this key, which the desktop shell sets before its page loads and the link the
 * service prints sets in a browser tab. Only a holder gets the approval token or changes anything, so a program that only
 * speaks HTTP to 127.0.0.1 can do neither, whatever headers it claims. A program running as the owner that reads this file can.
 *
 * Kept across restarts, like the gateway's delivery key, so an attached window or an open tab outlives a service
 * restart. Never logged. Its name keeps it out of the release snapshots; the Explorer never opens the data folder.
 * Imported by the desktop shell too: Node built-ins only.
 */
export function pageKeyFile(dataDir: string): string {
  return path.join(dataDir, 'page.key');
}

const KEY = /^[A-Za-z0-9_-]{43}$/;

/** The key, or undefined when no service has made one in this data folder. */
export function readPageKey(dataDir: string): string | undefined {
  try {
    const text = fs.readFileSync(pageKeyFile(dataDir), 'utf8').trim();
    return KEY.test(text) ? text : undefined;
  } catch {
    return undefined;
  }
}

/** The key, created on first use (owner-only file mode where the OS has one). */
export function pageKey(dataDir: string): string {
  const existing = readPageKey(dataDir);
  if (existing) return existing;
  fs.mkdirSync(dataDir, { recursive: true });
  const key = randomBytes(32).toString('base64url');
  fs.writeFileSync(pageKeyFile(dataDir), key + '\n', { mode: 0o600 });
  return key;
}

/** Cookies do not separate ports, so the name does: a stand-in on 4872 and the app on 4871 share a browser's 127.0.0.1. */
export function pageCookieName(port: number): string {
  return `aos-page-${port}`;
}

/** The Set-Cookie value for a browser tab. No Max-Age: it lasts as long as the browser session. Over http://, so not Secure. */
export function pageCookie(port: number, key: string): string {
  return `${pageCookieName(port)}=${key}; Path=/; HttpOnly; SameSite=Strict`;
}

export function sameKey(given: string | undefined, want: string): boolean {
  const a = Buffer.from(given ?? ''), b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The service's proof (security review 6.3, finding H1, 2026-11-10): how a program that holds the key tells this service
 * from anything else listening on its port, before it sends the key there. It sends a fresh random nonce to GET
 * /api/page/proof, which needs no key and answers only HMAC-SHA256 of the nonce under the key, and compares the answer
 * with its own in constant time. A listener that never read this data folder's page.key cannot answer, and an answer
 * collected earlier is no use against a nonce nobody has seen. The MAC also names the service's own port, so a listener on
 * another port that relays the question to the real service gets the answer for the real service's port, which a client
 * talking to the relay refuses. scripts/service-proof.mjs computes the same for the scripts; a test checks they agree.
 */
export const PROOF_ROUTE = '/api/page/proof';
export const PROOF_NONCE = /^[A-Za-z0-9_-]{43}$/;

/** A fresh nonce for one proof: 32 random bytes. */
export function proofNonce(): string {
  return randomBytes(32).toString('base64url');
}

/** What the service on 127.0.0.1:<port> that holds `key` answers for `nonce`. */
export function pageProof(key: string, port: number, nonce: string): string {
  return createHmac('sha256', key).update(`agentic-os page proof 1\n127.0.0.1:${port}\n${nonce}`).digest('base64url');
}

/**
 * The page's credential for one start of the service (review of claude/upgrade-sec-reads, finding 3, 2026-11-10):
 * HMAC-SHA256 under the page key of its own label, never the proof's, and this start's id, which is new on every start
 * and not secret (the proof route says it). The desktop window holds this, not the page key: the shell works it out
 * itself after the proof, so the key never leaves the shell, and a cookie a later listener on the port catches is worth
 * nothing once the service has started again. A browser tab gets it from the link the service prints. The page key
 * itself still opens everything, for the scripts that hold it and for older shells.
 */
export const START_ID = /^[A-Za-z0-9_-]{22}$/;
export function newStartId(): string {
  return randomBytes(16).toString('base64url');
}
export function pageSession(key: string, start: string): string {
  return createHmac('sha256', key).update(`agentic-os page session 1\n${start}`).digest('base64url');
}

/**
 * Whether a Cookie header holds the key, or this start's page credential: one check for the routes (isAppPage) and the
 * terminal sockets (start.ts).
 */
export function holdsPageKey(header: string | undefined, port: number, key: string, session?: string): boolean {
  const name = pageCookieName(port);
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      const value = part.slice(i + 1).trim();
      return sameKey(value, key) || (!!session && sameKey(value, session));
    }
  }
  return false;
}

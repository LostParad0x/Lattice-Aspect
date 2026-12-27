import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * The service's proof to the MCP gateway (review of claude/upgrade-sec-reads, finding 2, 2026-11-10). The gateway sends
 * its delivery key on every read and write; before it sends it anywhere it asks whatever listens on its backend port to
 * prove it holds that key: a fresh 32-byte nonce to GET /api/platform/mcp/proof (no key needed, never through the door),
 * answered with HMAC-SHA256 under the delivery key of this label, 127.0.0.1:<the service's own port> and the nonce,
 * compared in constant time. Its own label, never the page key's (lib/page-key.ts pageProof), so neither proof can stand
 * for the other. Asked before each request, since the gateway opens a connection for each, and again on each reconnect of
 * the event stream. A listener that cannot answer gets nothing. Node built-ins only: the gateway imports it.
 */
export const DELIVERY_PROOF_ROUTE = '/api/platform/mcp/proof';
export const DELIVERY_PROOF_NONCE = /^[A-Za-z0-9_-]{43}$/;

/** A fresh nonce for one proof: 32 random bytes. */
export function deliveryNonce(): string {
  return randomBytes(32).toString('base64url');
}

/** What the service on 127.0.0.1:<port> that holds the delivery `key` answers for `nonce`. */
export function deliveryProof(key: string, port: number, nonce: string): string {
  return createHmac('sha256', key).update(`agentic-os gateway proof 1\n127.0.0.1:${port}\n${nonce}`).digest('base64url');
}

/** Constant-time comparison of an answer with the expected proof. */
export function sameProof(given: string, want: string): boolean {
  const a = Buffer.from(given), b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

import { createHmac } from 'node:crypto';
import { cidrRange } from './net-addr.js';

/**
 * TURN credentials in coturn's shared-secret scheme (coturn's `use-auth-secret` with `static-auth-secret`; the TURN REST
 * API draft it implements): the username is `<expiry unix seconds>:<user>` and the password is the base64 HMAC-SHA-1 of
 * the username keyed with the shared secret. coturn recomputes the same HMAC and refuses a username whose expiry has
 * passed, so the service never has to tell coturn about a credential, and the secret itself never leaves the two.
 * SHA-1 here is coturn's defined scheme, not a choice made for this service.
 */
export function turnCredential(secret: string, expiresAtSeconds: number, user: string): { username: string; credential: string } {
  const username = `${expiresAtSeconds}:${user}`;
  return { username, credential: createHmac('sha1', secret).update(username).digest('base64') };
}

export interface TurnOffer {
  username: string;
  credential: string;
  ttlSeconds: number;
  expiresAt: string;
  /** Shaped as WebRTC's RTCIceServer list, so the page can pass it to RTCPeerConnection as it is. */
  iceServers: { urls: string[]; username?: string; credential?: string }[];
}

/** The first and last address of an IPv4 CIDR block, as coturn's `denied-peer-ip=<first>-<last>` wants them. */
export function ipv4Range(cidr: string): string {
  const [ip, bits] = cidr.split('/');
  const n = ip!.split('.').reduce((a, o) => a * 256 + Number(o), 0);
  const size = 2 ** (32 - Number(bits));
  const first = Math.floor(n / size) * size, last = first + size - 1;
  const text = (v: number) => [24, 16, 8, 0].map((s) => Math.floor(v / 2 ** s) % 256).join('.');
  return `${text(first)}-${text(last)}`;
}

/**
 * Blocks a TURN server must never relay to: private, loopback, link-local, carrier-grade NAT and multicast space, so a
 * credential cannot be used to reach the operator's own network. Written as CIDR blocks and expanded into coturn's
 * range syntax when the configuration is printed.
 */
export const TURN_DENIED_V4 = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4'];
// the unspecified address, NAT64 (64:ff9b::/96 and the local-use 64:ff9b:1::/48 of RFC 8215) and 6to4 (2002::/16),
// which could tunnel back into IPv4 space, the operator's private space included
export const TURN_DENIED_V6 = ['::', '::1', '64:ff9b::-64:ff9b::ffff:ffff', '64:ff9b:1::-64:ff9b:1:ffff:ffff:ffff:ffff:ffff', '2002::-2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff', '::ffff:0.0.0.0-::ffff:255.255.255.255', 'fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff'];

/**
 * A coturn configuration that matches this service: the same shared secret (so it is set in one place, the relay's
 * environment), the realm taken from the first TURN URL's host, the relay port range, and the peer blocks above.
 * `collab-relay turn-config > coturn/turnserver.conf` writes it; the file then holds the secret and is kept owner-only.
 */
export function coturnConfig(opts: { secret: string; turnUrls: string[]; minPort?: number; maxPort?: number; maxBps?: number; bpsCapacity?: number; extraDenied?: string[] }): string {
  const host = /^turns?:\[?([^\]:?]+)/.exec(opts.turnUrls[0] ?? '')?.[1] ?? 'relay.example.org';
  return [
    '# coturn configuration written by `collab-relay turn-config`. It holds the shared secret: keep it owner-only.',
    'listening-port=3478',
    `realm=${host}`,
    'use-auth-secret',
    `static-auth-secret=${opts.secret}`,
    'fingerprint',
    `min-port=${opts.minPort ?? 49160}`,
    `max-port=${opts.maxPort ?? 49200}`,
    'no-cli',
    'no-multicast-peers',
    // TURN over TCP to a peer (RFC 6062) would let a credential open TCP connections to any public host: off
    'no-tcp-relay',
    `max-bps=${opts.maxBps ?? 1_000_000}`,
    `bps-capacity=${opts.bpsCapacity ?? 50_000_000}`,
    'no-tlsv1',
    'no-tlsv1_1',
    'total-quota=200',
    'user-quota=12',
    'stale-nonce=600',
    'log-file=stdout',
    'simple-log',
    '# TURN over TLS (turns:) is off; DEPLOY.md says how to turn it on with a certificate.',
    '# tls-listening-port=5349',
    '# cert=/etc/coturn/certs/fullchain.pem',
    '# pkey=/etc/coturn/certs/privkey.pem',
    ...TURN_DENIED_V4.map((c) => `denied-peer-ip=${ipv4Range(c)}`),
    ...TURN_DENIED_V6.map((r) => `denied-peer-ip=${r}`),
    // the host's own public addresses (RELAY_TURN_DENIED_PEERS): with host networking coturn could otherwise reach
    // services the host listens on, through its own public address. IPv4 and IPv6 blocks are both written as ranges
    ...(opts.extraDenied ?? []).map((d) => `denied-peer-ip=${cidrRange(d)}`),
    '',
  ].join('\n');
}

/**
 * Credentials for one grant, valid for at least `ttlSeconds` and never past the grant's own expiry. Time is cut into
 * periods of `ttlSeconds`; a request in a period gets the end of the period after it as its expiry (between one and two
 * periods away), so every request a grant makes within one period gets the same username, `<expiry>:<grant id>`: coturn's `user-quota` counts sessions per username, and this makes it count them
 * per grant (at most two usernames are live for a grant at once, around a period's turn).
 */
export function turnOffer(opts: { secret: string; turnUrls: string[]; stunUrls: string[]; ttlSeconds: number; grantId: string; grantExpiresAt: number; nowSeconds: number }): TurnOffer {
  const rounded = (Math.floor(opts.nowSeconds / opts.ttlSeconds) + 2) * opts.ttlSeconds;
  const expires = Math.min(rounded, opts.grantExpiresAt);
  const { username, credential } = turnCredential(opts.secret, expires, opts.grantId);
  const iceServers: TurnOffer['iceServers'] = [{ urls: opts.turnUrls, username, credential }];
  if (opts.stunUrls.length) iceServers.push({ urls: opts.stunUrls });
  return { username, credential, ttlSeconds: expires - opts.nowSeconds, expiresAt: new Date(expires * 1000).toISOString(), iceServers };
}

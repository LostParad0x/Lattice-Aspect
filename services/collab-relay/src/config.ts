import fs from 'node:fs';
import path from 'node:path';
import { multiaddr } from '@multiformats/multiaddr';
import { parseCidr, type Cidr } from './net-addr.js';

/**
 * The service's configuration: environment variables, with an optional JSON file (RELAY_CONFIG_FILE) for the same keys.
 * An environment variable wins over the file. Everything is checked once at start, and every problem is reported in one
 * error, so an operator fixes the whole file in one pass instead of one restart per mistake.
 *
 * The defaults are the safe ones: limits are small enough that a leaked grant cannot turn the relay into a bulk proxy,
 * metrics listen on loopback only, and nothing trusts a forwarded address unless told it sits behind the proxy.
 */
export interface RelayConfig {
  stateDir: string;
  /** The signing secret for new grants, and the previous one, still accepted during a rotation. */
  grantSecret: string;
  grantSecretPrevious: string | undefined;
  publicUrl: string | undefined;

  listenHost: string;
  tcpPort: number | undefined;
  wsPort: number | undefined;
  announce: string[];
  maxConnections: number;
  connectionsPerSecondPerHost: number;
  maxReservations: number;
  maxReservationsPerGrant: number;
  reservationTtlSeconds: number;
  connectionMaxSeconds: number;
  connectionMaxBytes: number;
  maxRelayedPerPeer: number;
  grantWaitMs: number;
  unboundIdleSeconds: number;
  unboundMaxAgeSeconds: number;
  unboundSharePercent: number;
  unboundPerAddress: number;
  maxPeersPerGrant: number;
  maxPeersPerGrantLimit: number;
  grantPresentTimeoutMs: number;
  requireDialerGrant: boolean;
  grantBudgetBytes: number;
  grantBudgetWindowSeconds: number;
  connectsPerDestinationPerMinute: number;
  pendingPerClient: number;
  handshakeDeadlineMs: number;
  pendingMax: number;
  pendingReserved: number;
  recentGrantMinutes: number;
  recentGrantClients: number;
  maxConnectionsPerPeer: number;
  /** Undefined: peer ids per grant × maxConnectionsPerPeer. */
  maxConnectionsPerGrant: number | undefined;
  grantSharePercent: number;
  budgetSaveSeconds: number;
  unboundMaxBytes: number;
  unboundBytesTotal: number;

  httpHost: string;
  httpPort: number;
  trustProxy: boolean;
  trustedProxies: Cidr[];
  trustedProxiesAllowWide: boolean;
  recordMaxBytes: number;
  recordMaxTtlSeconds: number;
  recordHandleMinLength: number;
  recordsPerGrant: number;
  recordsTotal: number;
  ratePerGrantPerMinute: number;
  ratePerAddressPerMinute: number;
  purgeIntervalSeconds: number;

  turnSecret: string | undefined;
  turnUrls: string[];
  stunUrls: string[];
  turnTtlSeconds: number;
  turnRequestsPerGrantPerMinute: number;
  turnMaxBps: number;
  turnBpsCapacity: number;
  turnDeniedPeers: string[];

  metricsHost: string;
  metricsPort: number | undefined;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  revocationPollSeconds: number;
}

type Raw = Record<string, string | undefined>;

/** Every setting by name, with its default and what it is, which `.env.example` and the operator guide repeat. */
export const SETTINGS = {
  RELAY_STATE_DIR: { def: './state', what: 'state folder (identity key, grants, records)' },
  RELAY_GRANT_SECRET: { def: '', what: 'current grant signing secret, base64 or base64url, at least 32 bytes' },
  RELAY_GRANT_SECRET_PREVIOUS: { def: '', what: 'previous signing secret, still accepted during a rotation' },
  RELAY_PUBLIC_URL: { def: '', what: 'the public https address of the rendezvous API, for the settings block a grant prints' },
  RELAY_LISTEN_HOST: { def: '0.0.0.0', what: 'address the relay listens on' },
  RELAY_TCP_PORT: { def: '4001', what: 'relay TCP port; empty turns TCP off' },
  RELAY_WS_PORT: { def: '4002', what: 'relay WebSocket port (plain WS behind the TLS proxy); empty turns it off' },
  RELAY_ANNOUNCE: { def: '', what: 'comma-separated public multiaddrs the relay tells peers to use' },
  RELAY_MAX_CONNECTIONS: { def: '512', what: 'open connections in total' },
  RELAY_CONNECTIONS_PER_SECOND_PER_HOST: { def: '10', what: 'new sockets one client (IPv4 address or IPv6 /64) may open per second, counted at the public fronts' },
  RELAY_MAX_RESERVATIONS: { def: '128', what: 'relay reservations in total' },
  RELAY_MAX_RESERVATIONS_PER_GRANT: { def: '4', what: 'relay reservations one grant may hold at once' },
  RELAY_RESERVATION_TTL_SECONDS: { def: '3600', what: 'reservation lifetime before the peer must renew it' },
  RELAY_CONNECTION_MAX_SECONDS: { def: '3600', what: 'longest a relayed connection stays open' },
  RELAY_CONNECTION_MAX_BYTES: { def: '268435456', what: 'bytes one relayed connection may carry, both directions together' },
  RELAY_MAX_RELAYED_PER_PEER: { def: '4', what: 'relayed connections open at once to or from one peer' },
  RELAY_CONNECTS_PER_DESTINATION_PER_MINUTE: { def: '30', what: 'new relayed connections to one peer per minute' },
  RELAY_GRANT_BUDGET_BYTES: { def: '1073741824', what: 'relayed bytes one grant may move per budget window, charged to the dialing grant' },
  RELAY_GRANT_BUDGET_WINDOW_SECONDS: { def: '3600', what: 'length of the sliding grant byte budget window' },
  RELAY_BUDGET_SAVE_SECONDS: { def: '15', what: 'how often budget use is written to the state folder (a crash loses at most this much)' },
  RELAY_PENDING_PER_CLIENT: { def: '2', what: 'sockets one client (IPv4 address or IPv6 /64) may have that have not finished the libp2p handshake' },
  RELAY_HANDSHAKE_DEADLINE_MS: { def: '3000', what: 'a new socket that has not finished the libp2p handshake by then is closed' },
  RELAY_PENDING_MAX: { def: '48', what: 'sockets that have not finished the handshake, all clients together (kept below libp2p\'s own limit)' },
  RELAY_PENDING_RESERVED: { def: '16', what: 'of RELAY_PENDING_MAX, places kept for clients that presented a valid grant recently' },
  RELAY_RECENT_GRANT_MINUTES: { def: '30', what: 'how long a client that presented a valid grant may use the reserved places' },
  RELAY_RECENT_GRANT_CLIENTS: { def: '4096', what: 'most clients remembered for the reserved places (oldest forgotten first)' },
  RELAY_MAX_CONNECTIONS_PER_PEER: { def: '2', what: 'connections one peer id may hold at once, with or without a grant' },
  RELAY_MAX_CONNECTIONS_PER_GRANT: { def: '', what: 'connections the peers of one grant may hold together; empty: peer ids per grant times RELAY_MAX_CONNECTIONS_PER_PEER' },
  RELAY_GRANT_SHARE_PERCENT: { def: '25', what: 'share of RELAY_MAX_CONNECTIONS one grant may hold at most' },
  RELAY_GRANT_WAIT_MS: { def: '5000', what: 'how long a reservation that arrives before its grant waits for it' },
  RELAY_UNBOUND_IDLE_SECONDS: { def: '10', what: 'a connection with no grant and no allowed relayed connection is closed after this' },
  RELAY_UNBOUND_MAX_AGE_SECONDS: { def: '20', what: 'a connection with no grant is closed after this, whatever it carries' },
  RELAY_UNBOUND_SHARE_PERCENT: { def: '25', what: 'share of RELAY_MAX_CONNECTIONS that connections without a grant may hold' },
  RELAY_UNBOUND_PER_ADDRESS: { def: '8', what: 'connections without a grant one client address may hold' },
  RELAY_UNBOUND_MAX_BYTES: { def: '131072', what: 'bytes one socket may send before its peer presents a valid grant; past it the socket is closed' },
  RELAY_UNBOUND_BYTES_TOTAL: { def: '16777216', what: 'bytes all sockets without a grant may have sent, together; past it new sockets are refused' },
  RELAY_MAX_PEERS_PER_GRANT: { def: '4', what: 'peer ids that may be bound to one grant at once (a grant may set its own, up to the limit below)' },
  RELAY_MAX_PEERS_PER_GRANT_LIMIT: { def: '16', what: 'the most peer ids any grant may allow' },
  RELAY_GRANT_PRESENT_TIMEOUT_MS: { def: '5000', what: 'a grant presentation that has not arrived by then is reset' },
  RELAY_REQUIRE_DIALER_GRANT: { def: 'true', what: 'true: the peer dialing through the relay needs a grant too' },
  RELAY_HTTP_HOST: { def: '0.0.0.0', what: 'address the rendezvous API listens on' },
  RELAY_HTTP_PORT: { def: '8080', what: 'rendezvous API port (plain HTTP behind the TLS proxy)' },
  RELAY_TRUST_PROXY: { def: 'false', what: 'true: take the client address from the last X-Forwarded-For entry (API and WebSocket upgrades), from RELAY_TRUSTED_PROXIES only' },
  RELAY_TRUSTED_PROXIES: { def: '', what: 'comma-separated addresses or CIDR blocks of the proxy; required when RELAY_TRUST_PROXY is true; no /0, and no block wider than an IPv4 /16 or an IPv6 /48 unless the next setting is true' },
  RELAY_TRUSTED_PROXIES_ALLOW_WIDE: { def: 'false', what: 'true: accept RELAY_TRUSTED_PROXIES blocks wider than an IPv4 /16 or an IPv6 /48 (never /0)' },
  RELAY_RECORD_MAX_BYTES: { def: '4096', what: 'largest record blob, in bytes after decoding' },
  RELAY_RECORD_MAX_TTL_SECONDS: { def: '86400', what: 'longest a record may live' },
  RELAY_RECORD_HANDLE_MIN_LENGTH: { def: '22', what: 'shortest handle accepted (22 base64url characters is 132 bits)' },
  RELAY_RECORDS_PER_GRANT: { def: '32', what: 'records one grant may hold at once' },
  RELAY_RECORDS_TOTAL: { def: '100000', what: 'records held in total' },
  RELAY_RATE_PER_GRANT_PER_MINUTE: { def: '60', what: 'writes and credential requests per grant per minute' },
  RELAY_RATE_PER_ADDRESS_PER_MINUTE: { def: '120', what: 'requests per client address per minute' },
  RELAY_PURGE_INTERVAL_SECONDS: { def: '60', what: 'how often expired records are removed' },
  RELAY_TURN_SECRET: { def: '', what: "coturn's static-auth-secret; empty turns the TURN endpoint off" },
  RELAY_TURN_URLS: { def: '', what: 'comma-separated turn: and turns: URLs given out with credentials' },
  RELAY_STUN_URLS: { def: '', what: 'comma-separated stun: URLs given out with credentials' },
  RELAY_TURN_TTL_SECONDS: { def: '600', what: 'TURN credential period: credentials last one to two periods, so a revoked grant keeps TURN at most twice this' },
  RELAY_TURN_REQUESTS_PER_GRANT_PER_MINUTE: { def: '6', what: 'TURN credential requests per grant per minute' },
  RELAY_TURN_MAX_BPS: { def: '1000000', what: 'coturn max-bps: bytes per second one TURN session may relay' },
  RELAY_TURN_BPS_CAPACITY: { def: '50000000', what: 'coturn bps-capacity: bytes per second all TURN sessions together may relay (at least RELAY_TURN_MAX_BPS; coturn reads 0 as no limit, so 0 is refused)' },
  RELAY_TURN_DENIED_PEERS: { def: '', what: 'comma-separated extra addresses or CIDR blocks, IPv4 or IPv6, coturn must not relay to (the host\'s own public addresses)' },
  RELAY_METRICS_HOST: { def: '127.0.0.1', what: 'address the metrics endpoint listens on' },
  RELAY_METRICS_PORT: { def: '9464', what: 'metrics port; empty turns metrics off' },
  RELAY_LOG_LEVEL: { def: 'info', what: 'debug, info, warn or error' },
  RELAY_REVOCATION_POLL_SECONDS: { def: '5', what: 'how often the running service rereads revoked grants' },
} as const;

export type SettingName = keyof typeof SETTINGS;

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`The relay configuration has ${problems.length} problem${problems.length === 1 ? '' : 's'}:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/** The widest RELAY_TRUSTED_PROXIES blocks accepted without RELAY_TRUSTED_PROXIES_ALLOW_WIDE. */
export const TRUSTED_MIN_BITS_V4 = 16;
export const TRUSTED_MIN_BITS_V6 = 48;

/** Decodes a signing secret given as base64 or base64url; undefined when it is neither. */
export function secretBytes(secret: string): Buffer | undefined {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(secret)) return undefined;
  return Buffer.from(secret.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/** Reads the optional file and the environment into one map of setting names to strings. */
export function readRaw(env: NodeJS.ProcessEnv = process.env): Raw {
  const raw: Raw = {};
  const file = env.RELAY_CONFIG_FILE;
  if (file) {
    let parsed: unknown;
    try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { throw new ConfigError([`RELAY_CONFIG_FILE ${path.basename(file)} could not be read as JSON: ${(error as Error).message}`]); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ConfigError(['RELAY_CONFIG_FILE must hold one JSON object of setting names']);
    const unknown: string[] = [];
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!(k in SETTINGS)) { unknown.push(k); continue; }
      raw[k] = v == null ? undefined : String(v);
    }
    if (unknown.length) throw new ConfigError(unknown.map((k) => `RELAY_CONFIG_FILE names an unknown setting: ${k}`));
  }
  for (const k of Object.keys(SETTINGS)) if (env[k] !== undefined) raw[k] = env[k];
  return raw;
}

export interface LoadOptions {
  /** The grant secret is needed to serve and to issue, not to list, revoke, back up or restore. */
  needSecret?: boolean;
}

/** Builds and checks the configuration. Throws one ConfigError naming every problem. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, opts: LoadOptions = {}): RelayConfig {
  const raw = readRaw(env);
  const problems: string[] = [];
  const str = (k: SettingName) => (raw[k] ?? SETTINGS[k].def).trim();
  const int = (k: SettingName, min: number, max: number): number => {
    const s = str(k);
    const n = Number(s);
    if (!/^\d+$/.test(s) || !Number.isSafeInteger(n) || n < min || n > max) { problems.push(`${k} must be a whole number from ${min} to ${max} (got "${s}")`); return min; }
    return n;
  };
  const LOOPBACK_HOSTS = ['127.0.0.1', '::1', 'localhost'];
  // port 0 asks the system for any free port: right for tests on loopback, never for a public listener nobody can find
  const port = (k: SettingName, host: SettingName): number | undefined => {
    if (str(k) === '') return undefined;
    const n = int(k, 0, 65535);
    if (n === 0 && !LOOPBACK_HOSTS.includes(str(host))) problems.push(`${k} is 0 (any free port), which is only accepted with ${host} on loopback: name the port`);
    return n;
  };
  const bool = (k: SettingName): boolean => {
    const s = str(k).toLowerCase();
    if (!['true', 'false', '1', '0', 'yes', 'no'].includes(s)) { problems.push(`${k} must be true or false (got "${s}")`); return false; }
    return ['true', '1', 'yes'].includes(s);
  };
  const list = (k: SettingName) => str(k).split(',').map((s) => s.trim()).filter(Boolean);
  const secret = (k: SettingName, required: boolean): string | undefined => {
    const s = str(k);
    if (!s) { if (required) problems.push(`${k} is required: generate one with \`collab-relay grant new-secret\``); return undefined; }
    const bytes = secretBytes(s);
    if (!bytes || bytes.length < 32) problems.push(`${k} must be base64 or base64url and decode to at least 32 bytes`);
    return s;
  };

  const grantSecret = secret('RELAY_GRANT_SECRET', opts.needSecret ?? true) ?? '';
  const grantSecretPrevious = secret('RELAY_GRANT_SECRET_PREVIOUS', false);
  if (grantSecretPrevious && grantSecretPrevious === grantSecret) problems.push('RELAY_GRANT_SECRET_PREVIOUS is the same as RELAY_GRANT_SECRET: clear it, or set it to the secret being retired');

  const announce = list('RELAY_ANNOUNCE');
  for (const a of announce) { try { multiaddr(a); } catch { problems.push(`RELAY_ANNOUNCE has an address that is not a multiaddr: ${a}`); } }
  const turnUrls = list('RELAY_TURN_URLS'), stunUrls = list('RELAY_STUN_URLS');
  for (const u of turnUrls) if (!/^turns?:[^\s]+$/.test(u)) problems.push(`RELAY_TURN_URLS entries must start with turn: or turns: (got "${u}")`);
  for (const u of stunUrls) if (!/^stuns?:[^\s]+$/.test(u)) problems.push(`RELAY_STUN_URLS entries must start with stun: or stuns: (got "${u}")`);
  const turnSecret = str('RELAY_TURN_SECRET') || undefined;
  const turnDeniedPeers = list('RELAY_TURN_DENIED_PEERS');
  for (const d of turnDeniedPeers) if (!parseCidr(d)) problems.push(`RELAY_TURN_DENIED_PEERS entries must be IP addresses or CIDR blocks, IPv4 or IPv6 (got "${d}")`);
  const trustedProxies: Cidr[] = [];
  const allowWide = bool('RELAY_TRUSTED_PROXIES_ALLOW_WIDE');
  for (const t of list('RELAY_TRUSTED_PROXIES')) {
    const c = parseCidr(t);
    if (!c) { problems.push(`RELAY_TRUSTED_PROXIES entries must be IP addresses or CIDR blocks (got "${t}")`); continue; }
    // trusting a block means believing any address its hosts write in X-Forwarded-For: /0 is everyone, and a wide block
    // is rarely only proxies. Compose needs one address (Caddy's); a whole Docker network is a /16 at most
    const minBits = c.family === 4 ? TRUSTED_MIN_BITS_V4 : TRUSTED_MIN_BITS_V6;
    if (c.bits === 0) { problems.push(`RELAY_TRUSTED_PROXIES must not hold /0 (got "${t}"): that would believe any client's X-Forwarded-For; name the proxy's own address`); continue; }
    if (c.bits < minBits && !allowWide) { problems.push(`RELAY_TRUSTED_PROXIES block "${t}" is wider than an IPv${c.family} /${minBits}: name the proxy's address, or set RELAY_TRUSTED_PROXIES_ALLOW_WIDE=true if every host in it is a proxy you run`); continue; }
    trustedProxies.push(c);
  }
  if (turnSecret && turnSecret.length < 16) problems.push('RELAY_TURN_SECRET must be at least 16 characters');
  if (turnSecret && !turnUrls.length) problems.push('RELAY_TURN_SECRET is set but RELAY_TURN_URLS is empty: name the coturn URLs to give out');
  const publicUrl = str('RELAY_PUBLIC_URL') || undefined;
  if (publicUrl && !/^https?:\/\/[^\s/]+(\/[^\s]*)?$/.test(publicUrl)) problems.push(`RELAY_PUBLIC_URL must be an http or https address (got "${publicUrl}")`);
  const level = str('RELAY_LOG_LEVEL');
  if (!['debug', 'info', 'warn', 'error'].includes(level)) problems.push(`RELAY_LOG_LEVEL must be debug, info, warn or error (got "${level}")`);

  const httpPort = port('RELAY_HTTP_PORT', 'RELAY_HTTP_HOST');
  if (httpPort === undefined) problems.push('RELAY_HTTP_PORT must be set: the rendezvous API always listens');
  const config: RelayConfig = {
    stateDir: path.resolve(str('RELAY_STATE_DIR') || './state'),
    grantSecret,
    grantSecretPrevious,
    publicUrl,
    listenHost: str('RELAY_LISTEN_HOST'),
    tcpPort: port('RELAY_TCP_PORT', 'RELAY_LISTEN_HOST'),
    wsPort: port('RELAY_WS_PORT', 'RELAY_LISTEN_HOST'),
    announce,
    maxConnections: int('RELAY_MAX_CONNECTIONS', 8, 100000),
    connectionsPerSecondPerHost: int('RELAY_CONNECTIONS_PER_SECOND_PER_HOST', 1, 10000),
    maxReservations: int('RELAY_MAX_RESERVATIONS', 1, 100000),
    maxReservationsPerGrant: int('RELAY_MAX_RESERVATIONS_PER_GRANT', 1, 1000),
    reservationTtlSeconds: int('RELAY_RESERVATION_TTL_SECONDS', 60, 86400),
    connectionMaxSeconds: int('RELAY_CONNECTION_MAX_SECONDS', 1, 86400),
    connectionMaxBytes: int('RELAY_CONNECTION_MAX_BYTES', 16384, 2 ** 36),
    maxRelayedPerPeer: int('RELAY_MAX_RELAYED_PER_PEER', 1, 1000),
    grantWaitMs: int('RELAY_GRANT_WAIT_MS', 0, 25000),
    unboundIdleSeconds: int('RELAY_UNBOUND_IDLE_SECONDS', 1, 3600),
    unboundMaxAgeSeconds: int('RELAY_UNBOUND_MAX_AGE_SECONDS', 1, 3600),
    unboundSharePercent: int('RELAY_UNBOUND_SHARE_PERCENT', 1, 100),
    unboundPerAddress: int('RELAY_UNBOUND_PER_ADDRESS', 1, 100000),
    maxPeersPerGrant: int('RELAY_MAX_PEERS_PER_GRANT', 1, 1000),
    maxPeersPerGrantLimit: int('RELAY_MAX_PEERS_PER_GRANT_LIMIT', 1, 1000),
    grantPresentTimeoutMs: int('RELAY_GRANT_PRESENT_TIMEOUT_MS', 100, 30000),
    requireDialerGrant: bool('RELAY_REQUIRE_DIALER_GRANT'),
    grantBudgetBytes: int('RELAY_GRANT_BUDGET_BYTES', 65536, 2 ** 44),
    grantBudgetWindowSeconds: int('RELAY_GRANT_BUDGET_WINDOW_SECONDS', 60, 31 * 86400),
    connectsPerDestinationPerMinute: int('RELAY_CONNECTS_PER_DESTINATION_PER_MINUTE', 1, 100000),
    pendingPerClient: int('RELAY_PENDING_PER_CLIENT', 1, 1000),
    handshakeDeadlineMs: int('RELAY_HANDSHAKE_DEADLINE_MS', 200, 30000),
    pendingMax: int('RELAY_PENDING_MAX', 2, 10000),
    pendingReserved: int('RELAY_PENDING_RESERVED', 0, 10000),
    recentGrantMinutes: int('RELAY_RECENT_GRANT_MINUTES', 1, 7 * 1440),
    recentGrantClients: int('RELAY_RECENT_GRANT_CLIENTS', 1, 1000000),
    maxConnectionsPerPeer: int('RELAY_MAX_CONNECTIONS_PER_PEER', 1, 1000),
    maxConnectionsPerGrant: str('RELAY_MAX_CONNECTIONS_PER_GRANT') === '' ? undefined : int('RELAY_MAX_CONNECTIONS_PER_GRANT', 1, 100000),
    grantSharePercent: int('RELAY_GRANT_SHARE_PERCENT', 1, 100),
    budgetSaveSeconds: int('RELAY_BUDGET_SAVE_SECONDS', 1, 3600),
    unboundMaxBytes: int('RELAY_UNBOUND_MAX_BYTES', 16384, 16 * 1024 * 1024),
    unboundBytesTotal: int('RELAY_UNBOUND_BYTES_TOTAL', 1024 * 1024, 2 ** 32),
    httpHost: str('RELAY_HTTP_HOST'),
    httpPort: httpPort ?? 0,
    trustProxy: bool('RELAY_TRUST_PROXY'),
    trustedProxies,
    trustedProxiesAllowWide: allowWide,
    recordMaxBytes: int('RELAY_RECORD_MAX_BYTES', 64, 65536),
    recordMaxTtlSeconds: int('RELAY_RECORD_MAX_TTL_SECONDS', 10, 7 * 86400),
    recordHandleMinLength: int('RELAY_RECORD_HANDLE_MIN_LENGTH', 16, 128),
    recordsPerGrant: int('RELAY_RECORDS_PER_GRANT', 1, 100000),
    recordsTotal: int('RELAY_RECORDS_TOTAL', 1, 10000000),
    ratePerGrantPerMinute: int('RELAY_RATE_PER_GRANT_PER_MINUTE', 1, 100000),
    ratePerAddressPerMinute: int('RELAY_RATE_PER_ADDRESS_PER_MINUTE', 1, 100000),
    purgeIntervalSeconds: int('RELAY_PURGE_INTERVAL_SECONDS', 1, 3600),
    turnSecret,
    turnUrls,
    stunUrls,
    turnTtlSeconds: int('RELAY_TURN_TTL_SECONDS', 60, 86400),
    turnRequestsPerGrantPerMinute: int('RELAY_TURN_REQUESTS_PER_GRANT_PER_MINUTE', 1, 10000),
    turnMaxBps: int('RELAY_TURN_MAX_BPS', 1000, 2 ** 40),
    turnBpsCapacity: int('RELAY_TURN_BPS_CAPACITY', 1000, 2 ** 40),
    turnDeniedPeers,
    metricsHost: str('RELAY_METRICS_HOST'),
    metricsPort: port('RELAY_METRICS_PORT', 'RELAY_METRICS_HOST'),
    logLevel: level as RelayConfig['logLevel'],
    revocationPollSeconds: int('RELAY_REVOCATION_POLL_SECONDS', 1, 3600),
  };
  if (config.maxPeersPerGrant > config.maxPeersPerGrantLimit) problems.push('RELAY_MAX_PEERS_PER_GRANT is above RELAY_MAX_PEERS_PER_GRANT_LIMIT');
  if (config.unboundIdleSeconds > config.unboundMaxAgeSeconds) problems.push('RELAY_UNBOUND_IDLE_SECONDS is above RELAY_UNBOUND_MAX_AGE_SECONDS');
  if (config.pendingReserved >= config.pendingMax) problems.push('RELAY_PENDING_RESERVED must be below RELAY_PENDING_MAX, or clients without a recent grant get no place at all');
  // without a list, any client that reaches the port directly could name any address it likes in X-Forwarded-For
  if (config.trustProxy && !config.trustedProxies.length) problems.push('RELAY_TRUST_PROXY is true but RELAY_TRUSTED_PROXIES is empty: name the proxy\'s addresses (docker-compose.yml sets them), or turn trust off');
  if (config.tcpPort === undefined && config.wsPort === undefined) problems.push('RELAY_TCP_PORT and RELAY_WS_PORT are both empty: the relay needs at least one listener');
  if (problems.length) throw new ConfigError(problems);
  return config;
}

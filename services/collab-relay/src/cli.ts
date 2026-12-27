import fs from 'node:fs';
import http from 'node:http';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { ConfigError, loadConfig, type RelayConfig } from './config.js';
import { GrantStore, newSecret, type GrantLimits } from './grants.js';
import { createLogger } from './log.js';
import { startService } from './service.js';
import { coturnConfig } from './turn.js';
import { RecordStore } from './records.js';
import { createBackup, ensureStateDir, FILE_MODE, loadOrCreateIdentity, restoreBackup, statePaths } from './state.js';

/**
 * The command line, `collab-relay <command>`:
 *   serve                                 run the relay and rendezvous service
 *   healthcheck                           exit 0 when /healthz answers (the container's health check)
 *   identity                              print the relay's peer id and the addresses it announces
 *   turn-config                           print a coturn configuration with the same shared secret
 *   grant new-secret                      print a fresh signing secret
 *   grant issue [options]                 issue a grant and print the connection settings for its holder, once
 *   grant list [--json]                   list issued grants (never their tokens)
 *   grant revoke <id>                     revoke a grant
 *   backup <file|-> [--no-records]        write the state folder to one file, or to standard output (it holds the key)
 *   restore <file|-> [--force]            restore a backup into the state folder, from a file or standard input
 * Output for a person goes to `out`; nothing here writes a secret to the log.
 */
export interface CliIo { out: (s: string) => void; err: (s: string) => void; env: NodeJS.ProcessEnv; stdin?: () => Promise<string> }

const USAGE = `Usage: collab-relay <command>
  serve                      run the service
  healthcheck                exit 0 when the service answers /healthz
  identity                   print the relay peer id and announced addresses
  turn-config                print a coturn turnserver.conf that matches this service
  grant new-secret           print a fresh signing secret (32 random bytes, base64url)
  grant issue [--label <text>] [--expires <n>m|h|d] [--peer <peerId>]... [--reservations <n>]
              [--records <n>] [--rate <n per minute>] [--relay-bytes <n>] [--relay-seconds <n>]
              [--devices <n peer ids>] [--budget-bytes <n per window>]
  grant list [--json]
  grant revoke <grant id>
  backup <file|-> [--no-records]       - writes to standard output
  restore <file|-> [--force]           - reads standard input`;

function flags(args: string[]) {
  const values = new Map<string, string[]>(), bare: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith('--')) { bare.push(a); continue; }
    const name = a.slice(2);
    const boolean = ['json', 'no-records', 'force'].includes(name);
    const v = boolean ? 'true' : args[++i];
    if (v === undefined) throw new Error(`--${name} needs a value`);
    values.set(name, [...(values.get(name) ?? []), v]);
  }
  return { get: (n: string) => values.get(n)?.at(-1), all: (n: string) => values.get(n) ?? [], has: (n: string) => values.has(n), bare, names: [...values.keys()] };
}

const duration = (s: string) => {
  const m = /^(\d+)(m|h|d)$/.exec(s);
  if (!m) throw new Error(`--expires takes a number and m, h or d, such as 30d (got "${s}")`);
  return Number(m[1]) * { m: 60, h: 3600, d: 86400 }[m[2] as 'm' | 'h' | 'd'];
};
const positive = (name: string, s: string | undefined) => {
  if (s === undefined) return undefined;
  const n = Number(s);
  if (!/^\d+$/.test(s) || !Number.isSafeInteger(n) || n < 1) throw new Error(`--${name} takes a whole number above zero (got "${s}")`);
  return n;
};

async function relayAddresses(config: RelayConfig): Promise<{ peerId: string; addrs: string[] }> {
  ensureStateDir(config.stateDir);
  const { key } = await loadOrCreateIdentity(config.stateDir);
  const peerId = peerIdFromPrivateKey(key).toString();
  return { peerId, addrs: config.announce.map((a) => `${a.replace(/\/p2p\/[^/]+$/, '')}/p2p/${peerId}`) };
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const [command, sub, ...rest] = argv;
  try {
    if (!command || command === 'help' || command === '--help') { io.out(USAGE); return command ? 0 : 1; }

    if (command === 'grant' && sub === 'new-secret') { io.out(newSecret()); return 0; }

    if (command === 'serve') return await serve(io);

    if (command === 'healthcheck') {
      const config = loadConfig(io.env, { needSecret: false });
      const host = ['0.0.0.0', '::', ''].includes(config.httpHost) ? '127.0.0.1' : config.httpHost;
      const ok = await new Promise<boolean>((resolve) => {
        const req = http.get({ host, port: config.httpPort, path: '/healthz', timeout: 3000 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
        req.on('timeout', () => { req.destroy(); resolve(false); });
        req.on('error', () => resolve(false));
      });
      return ok ? 0 : 1;
    }

    if (command === 'identity') {
      const config = loadConfig(io.env, { needSecret: false });
      const { peerId, addrs } = await relayAddresses(config);
      io.out(JSON.stringify({ peerId, relay: addrs }, null, 2));
      if (!addrs.length) io.err('RELAY_ANNOUNCE is empty: set it to the public addresses peers should use (see DEPLOY.md).');
      return 0;
    }

    if (command === 'turn-config') {
      const config = loadConfig(io.env, { needSecret: false });
      if (!config.turnSecret) throw new Error('RELAY_TURN_SECRET is empty: set it (and RELAY_TURN_URLS) first; coturn uses the same secret.');
      io.out(coturnConfig({ secret: config.turnSecret, turnUrls: config.turnUrls, maxBps: config.turnMaxBps, bpsCapacity: config.turnBpsCapacity, extraDenied: config.turnDeniedPeers }));
      return 0;
    }

    if (command === 'grant') {
      const issuing = sub === 'issue';
      const config = loadConfig(io.env, { needSecret: issuing });
      ensureStateDir(config.stateDir);
      const store = new GrantStore({ stateDir: config.stateDir, secret: issuing ? config.grantSecret : undefined });
      if (issuing) {
        const f = flags(rest);
        const known = ['label', 'expires', 'peer', 'reservations', 'records', 'rate', 'relay-bytes', 'relay-seconds', 'devices', 'budget-bytes'];
        const unknown = f.names.filter((n) => !known.includes(n));
        if (unknown.length || f.bare.length) throw new Error(`grant issue does not take ${[...unknown.map((n) => `--${n}`), ...f.bare].join(', ')}`);
        const limits: GrantLimits = {
          reservations: positive('reservations', f.get('reservations')),
          records: positive('records', f.get('records')),
          rate: positive('rate', f.get('rate')),
          relayBytes: positive('relay-bytes', f.get('relay-bytes')),
          relaySeconds: positive('relay-seconds', f.get('relay-seconds')),
          devices: positive('devices', f.get('devices')),
          budgetBytes: positive('budget-bytes', f.get('budget-bytes')),
        };
        if (limits.devices && limits.devices > config.maxPeersPerGrantLimit) throw new Error(`--devices is above RELAY_MAX_PEERS_PER_GRANT_LIMIT (${config.maxPeersPerGrantLimit})`);
        const { token, grant } = store.issue({ label: f.get('label'), ttlSeconds: duration(f.get('expires') ?? '30d'), limits, peers: f.all('peer') });
        const { addrs } = await relayAddresses(config);
        io.out(`Issued grant ${grant.id}${grant.label ? ` (${grant.label})` : ''}, expiring ${new Date(grant.expiresAt * 1000).toISOString()}.`);
        io.out('Give its holder these connection settings. The token is shown only now and is not kept anywhere:');
        io.out(JSON.stringify({ relay: addrs, rendezvous: config.publicUrl ?? null, grant: token }, null, 2));
        if (!addrs.length) io.err('RELAY_ANNOUNCE is empty, so the settings name no relay address; set it and run `collab-relay identity`.');
        if (!config.publicUrl) io.err('RELAY_PUBLIC_URL is empty, so the settings name no rendezvous address.');
        return 0;
      }
      if (sub === 'list') {
        const rows = store.list();
        if (flags(rest).has('json')) { io.out(JSON.stringify(rows, null, 2)); return 0; }
        if (!rows.length) { io.out('No grants issued yet.'); return 0; }
        for (const g of rows) io.out(`${g.id}  ${g.status.padEnd(7)}  expires ${new Date(g.expiresAt * 1000).toISOString()}  ${g.label || '-'}${g.peers ? `  peers:${g.peers.length}` : ''}${g.limits ? `  limits:${JSON.stringify(g.limits)}` : ''}`);
        return 0;
      }
      if (sub === 'revoke') {
        const id = rest[0];
        if (!id) throw new Error('grant revoke needs a grant id (see grant list)');
        const fresh = store.revoke(id);
        // a revoked grant's records go at once, not when they expire
        const removed = await RecordStore.deleteWriterFiles(statePaths(config.stateDir).records, id);
        io.out(fresh ? `Revoked ${id} and removed its ${removed} record${removed === 1 ? '' : 's'}. A running service drops it within ${config.revocationPollSeconds} seconds.` : `${id} was already revoked${removed ? `; removed ${removed} record${removed === 1 ? '' : 's'} it still had` : ''}.`);
        return 0;
      }
      io.err(USAGE);
      return 1;
    }

    if (command === 'backup') {
      const config = loadConfig(io.env, { needSecret: false });
      if (!sub) throw new Error('backup needs a file to write');
      const f = flags(rest);
      const backup = createBackup(config.stateDir, { records: !f.has('no-records') });
      const said = `Wrote ${Object.keys(backup.files).length} state files to the backup. It holds the relay identity key: keep it like a secret.`;
      // "-" writes to standard output, so a container's backup can land on the host without a file inside it
      if (sub === '-') { io.out(JSON.stringify(backup)); io.err(said); return 0; }
      fs.writeFileSync(sub, JSON.stringify(backup), { mode: FILE_MODE, flag: 'wx' });
      io.out(said);
      return 0;
    }

    if (command === 'restore') {
      const config = loadConfig(io.env, { needSecret: false });
      if (!sub) throw new Error('restore needs a backup file to read, or - for standard input');
      const f = flags(rest);
      const text = sub === '-' ? await (io.stdin ?? (() => Promise.reject(new Error('no standard input'))))() : fs.readFileSync(sub, 'utf8');
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { throw new Error('This is not a relay backup file (it is not JSON).'); }
      const { restored } = restoreBackup(config.stateDir, parsed, { force: f.has('force') });
      io.out(`Restored ${restored} state files. Start the service to use them.`);
      return 0;
    }

    io.err(USAGE);
    return 1;
  } catch (error) {
    io.err(error instanceof ConfigError ? error.message : `collab-relay: ${(error as Error).message}`);
    return error instanceof ConfigError ? 78 : 1;
  }
}

async function serve(io: CliIo): Promise<number> {
  const config = loadConfig(io.env);
  const log = createLogger({ level: config.logLevel });
  const service = await startService(config, { log });
  return await new Promise<number>((resolve) => {
    let exiting = false;
    const shutdown = (signal: string) => {
      if (exiting) return;
      exiting = true;
      log.info('shutting down', { signal });
      // a stop that hangs must not keep a container from stopping; Docker waits ten seconds before it kills
      const hard = setTimeout(() => { log.error('shutdown took too long; exiting'); resolve(1); }, 8000);
      hard.unref();
      service.stop().then(() => { clearTimeout(hard); resolve(0); }, (error) => { log.error('shutdown failed', { error }); resolve(1); });
    };
    process.once('SIGTERM', () => shutdown('SIGTERM'));
    process.once('SIGINT', () => shutdown('SIGINT'));
  });
}

import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RelayConfig } from './config.js';
import { GrantStore } from './grants.js';
import { createApi } from './http.js';
import type { Logger } from './log.js';
import { createMetricsServer, Metrics } from './metrics.js';
import { RecordStore } from './records.js';
import { startRelay, type Relay } from './relay.js';
import { ensureStateDir, loadOrCreateIdentity, statePaths, stateWritable, writeHeartbeat } from './state.js';

/**
 * The whole service in one process: the relay, the rendezvous API and the metrics endpoint, over one state folder.
 * `stop()` is the graceful shutdown SIGTERM runs: the API stops taking requests and finishes the ones in flight, the
 * relay closes its connections, and the timers stop, so the process can exit on its own.
 */
export interface Service {
  relay: Relay;
  grants: GrantStore;
  records: RecordStore;
  metrics: Metrics;
  api: http.Server;
  apiPort(): number;
  metricsPort(): number | undefined;
  stop(): Promise<void>;
}

const listen = (server: http.Server, port: number, host: string) => new Promise<void>((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, host, () => { server.off('error', reject); resolve(); });
});

const close = (server: http.Server, graceMs: number) => new Promise<void>((resolve) => {
  if (!server.listening) { resolve(); return; }
  const force = setTimeout(() => server.closeAllConnections(), graceMs);
  server.close(() => { clearTimeout(force); resolve(); });
  server.closeIdleConnections();
});

export async function startService(config: RelayConfig, opts: { log: Logger; now?: () => number }): Promise<Service> {
  const { log } = opts;
  const now = opts.now ?? Date.now;
  const startedAt = now();
  log.addSecret(config.grantSecret);
  if (config.grantSecretPrevious) log.addSecret(config.grantSecretPrevious);
  if (config.turnSecret) log.addSecret(config.turnSecret);

  ensureStateDir(config.stateDir);
  const { key, created } = await loadOrCreateIdentity(config.stateDir, log);
  if (created) log.info('created the relay identity key', { file: 'identity/relay.key' });
  const grants = new GrantStore({ stateDir: config.stateDir, secret: config.grantSecret, previousSecret: config.grantSecretPrevious, now });
  const records = new RecordStore(statePaths(config.stateDir).records, now);
  const opened = records.open();
  log.info('records loaded', opened);

  const metrics = new Metrics();
  const purged = metrics.counter('records_expired_total', 'Records removed because their time ran out');
  const relay = await startRelay({ config, grants, privateKey: key, log, metrics, now });
  metrics.gauge('relay_reservations_active', 'Relay reservations held now', () => relay.node.services.relay.reservations.size);
  metrics.gauge('relay_connections_open', 'Peer connections open now', () => relay.node.getConnections().length);
  metrics.gauge('relay_bound_peers', 'Connected peers that presented a valid grant', () => relay.boundPeers());
  metrics.gauge('records_stored', 'Rendezvous records held now', () => records.size);
  metrics.gauge('process_uptime_seconds', 'Seconds since the service started', () => Math.round((now() - startedAt) / 1000));
  metrics.gauge('process_resident_memory_bytes', 'Resident memory of the process', () => process.memoryUsage().rss);

  let stateOk = stateWritable(config.stateDir);
  const api = createApi({ config, grants, records, log, metrics, now, ready: () => ({ relay: relay.listening(), state: stateOk, grants: grants.revocationsReadable() }) });
  let metricsServer: http.Server | undefined;
  try {
    await listen(api, config.httpPort, config.httpHost);
    if (config.metricsPort !== undefined) { metricsServer = createMetricsServer(metrics); await listen(metricsServer, config.metricsPort, config.metricsHost); }
  } catch (error) {
    await close(api, 0);
    await relay.stop();
    throw error;
  }

  const beat = () => { try { writeHeartbeat(config.stateDir, startedAt); stateOk = true; } catch (error) { if (stateOk) log.error('the state folder cannot be written', { error }); stateOk = false; } };
  beat();
  const timers = [
    setInterval(beat, 5000),
    setInterval(() => {
      const before = grants.revocationsReadable();
      relay.sweepGrants().then(async () => {
        if (!grants.revocationsReadable()) { if (before) log.error('the revocation list cannot be read: refusing every grant until it can (readiness reports it)'); return; }
        if (!before) log.info('the revocation list reads cleanly again');
        // a revoked grant's records go with it
        for (const id of grants.revokedIds()) { const n = await records.deleteByWriter(id); if (n) log.info('removed the records of a revoked grant', { grantId: id, count: n }); }
      }).catch((error) => log.error('grant sweep failed', { error }));
    }, config.revocationPollSeconds * 1000),
    setInterval(() => { records.purge().then((n) => { if (n) { purged(undefined, n); log.info('expired records removed', { count: n }); } }, (error) => log.error('record purge failed', { error })); }, config.purgeIntervalSeconds * 1000),
  ];
  for (const t of timers) t.unref();

  const portOf = (s: http.Server) => (s.address() as AddressInfo).port;
  log.info('service ready', { api: `${config.httpHost}:${portOf(api)}`, metrics: metricsServer ? `${config.metricsHost}:${portOf(metricsServer)}` : 'off', relayPeerId: relay.peerId.toString() });

  let stopping: Promise<void> | undefined;
  return {
    relay, grants, records, metrics, api,
    apiPort: () => portOf(api),
    metricsPort: () => (metricsServer ? portOf(metricsServer) : undefined),
    stop() {
      stopping ??= (async () => {
        for (const t of timers) clearInterval(t);
        await Promise.all([close(api, 3000), metricsServer ? close(metricsServer, 1000) : undefined]);
        await relay.stop();
        log.info('service stopped');
      })();
      return stopping;
    },
  };
}

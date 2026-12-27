import type { ConnectedAgentUsage, CrewUsage, LocalUsageState } from '../../shared/platform.js';
import { localEndpoint, notRunning, readStatus, type LocalStatus } from '../agents/managed/local-client.js';
import { runtimeLabel } from '../../shared/identity.js';
import { readHermesUsage, type HermesUsageRecord } from '../agents/managed/hermes.js';
import { contextShortText, tokensLabel, type LocalServerState } from '../../shared/local-runtimes.js';

/**
 * The Local row in the usage list (WP11, 2026-11-04): a local model server has no quota, so the row says so and shows
 * only what the server itself reports in /v1/status (the model, whether it is loaded, its context, the last reply's decode
 * speed, VRAM when reported). Never an estimate (the owner’s rule, 2026-10-24). The status bar asks every minute, so a reading
 * is kept for 30 seconds and a read never waits more than two.
 */
const KEEP_MS = 30_000, WAIT_MS = 2_000;

/** `local` (wave 5 P2, 2026-11-05; CrewUsage.local since 2026-11-06), required on this row: its server state as data, so the lists say "no quota · not running" rather than
 * "not reported" under a weekly heading (usage-view.ts reads it). */
export type LocalUsageRow = Omit<CrewUsage, 'callsign'> & { local: LocalUsageState };

const telemetry = (r: LocalStatus | LocalServerState) => ({
  ...(r.decodeTokensPerSecond !== undefined ? { decodeTokensPerSecond: r.decodeTokensPerSecond } : {}),
  ...(r.vramUsedMib !== undefined ? { vramUsedMib: r.vramUsedMib } : {}),
  ...(r.vramTotalMib !== undefined ? { vramTotalMib: r.vramTotalMib } : {}),
});

const gib = (mib: number) => `${(mib / 1024).toFixed(1)} GB`;

/** The row from a status reading, or from the reason there is none. */
export function localUsageRow(host: string, reading: LocalStatus | { error: string; at: string }): LocalUsageRow {
  // named for its sub-runtime (WP11b, 2026-11-04): Local · Strata beside Local · Hermes
  const name = `${runtimeLabel('local')} · Strata`, base = { id: 'local', name, platform: name, windows: [] as CrewUsage['windows'], scope: `The model server at ${host}` };
  if ('error' in reading) return { ...base, state: 'unknown', source: `Strata at ${host}`, observedAt: reading.at, notes: [reading.error, 'local · no quota'], local: { kind: 'server', state: /not running/.test(reading.error) ? 'not-running' : 'failed' } };
  const facts = [
    reading.model ? `${reading.model}${reading.loaded === false ? ' (not loaded)' : ' loaded'}` : undefined,
    reading.context ? `${Math.round(reading.context / 1024)}K context` : undefined,
    reading.decodeTokensPerSecond !== undefined ? `${reading.decodeTokensPerSecond} tokens/s on its last reply` : undefined,
    reading.vramUsedMib !== undefined && reading.vramTotalMib ? `VRAM ${gib(reading.vramUsedMib)} of ${gib(reading.vramTotalMib)}` : undefined,
  ].filter((x): x is string => !!x);
  return { ...base, state: 'observed', source: `Strata /v1/status at ${host}`, observedAt: reading.observedAt, notes: ['local · no quota', ...(facts.length ? [facts.join(' · ')] : [])],
    local: { kind: 'server', state: 'running', ...telemetry(reading), ...(reading.model ? { model: reading.model } : {}), ...(reading.context ? { context: reading.context } : {}) } };
}

/**
 * The Local · Hermes row (WP11b, 2026-11-04): only what Hermes itself reported, which is its last turn's token counters in
 * the ACP prompt response (saved by the adapter in data/local-hermes/usage.json). Hermes has no quota here, and no model
 * server is asked for anything (the configured model address is only named).
 */
export function hermesUsageRow(record: HermesUsageRecord | undefined, modelUrl?: string): LocalUsageRow {
  const name = `${runtimeLabel('local')} · Hermes`, base = { id: 'local-hermes', name, platform: name, windows: [] as CrewUsage['windows'], scope: modelUrl ? `Hermes on this PC, calling its model at ${modelUrl}` : 'Hermes on this PC' };
  if (!record) return { ...base, state: 'unknown', source: 'Hermes (hermes acp)', notes: ['Hermes has not reported a turn yet', 'local · no quota'], local: { kind: 'hermes' } };
  const u = record.usage, n = (k: string) => (typeof u[k] === 'number' ? u[k]!.toLocaleString('en-US') : undefined);
  const facts = [record.model, n('inputTokens') && `${n('inputTokens')} input`, n('outputTokens') && `${n('outputTokens')} output`, n('totalTokens') && `${n('totalTokens')} total tokens`, n('cachedReadTokens') && `${n('cachedReadTokens')} cached`].filter((x): x is string => !!x);
  return { ...base, state: 'observed', source: 'Hermes, its own report of its last turn (ACP prompt response)', observedAt: record.observedAt, notes: ['local · no quota', ...(facts.length ? [`last turn: ${facts.join(' · ')}`] : [])], local: { kind: 'hermes', ...(record.model ? { model: record.model } : {}) } };
}

/**
 * One row per Local endpoint (WP11c, 2026-11-04): its server's state (not running, starting, failed, or running with the
 * model it reports), from the same LocalServers the Start button uses. The first endpoint keeps the row id "local".
 */
export function endpointUsageRow(s: LocalServerState, first: boolean): LocalUsageRow {
  const local: LocalUsageState = { kind: 'server', endpoint: s.id, state: s.state, ...(s.contextTokens ? { contextTokens: s.contextTokens } : {}),
    ...(s.state === 'running' ? { ...telemetry(s), ...(s.model ? { model: s.model } : {}), ...(s.context ? { context: s.context } : {}), ...(s.contextShort ? { contextShort: true } : {}) } : {}) };
  const name = `${runtimeLabel('local')} · ${s.label}`, base = { id: first ? 'local' : `local-${s.id}`, name, platform: name, windows: [] as CrewUsage['windows'], scope: `The model server at ${s.host}`, local };
  const at = new Date().toISOString();
  if (s.state === 'starting') return { ...base, state: 'unknown', source: `Lattice Aspect starting ${s.label}`, observedAt: at, notes: [`starting · ${s.elapsedSec ?? 0} s of up to ${s.timeoutSec} s`, 'local · no quota'] };
  if (s.state === 'stopping') return { ...base, state: 'unknown', source: `Lattice Aspect stopping ${s.label}`, observedAt: at, notes: ['stopping', 'local · no quota'] };
  if (s.state === 'failed') return { ...base, state: 'unknown', source: `${s.label} at ${s.host}`, observedAt: at, notes: [`start failed: ${s.detail ?? 'the server did not answer'}`, 'local · no quota'] };
  if (s.state === 'not-running') return { ...base, state: 'unknown', source: `${s.label} at ${s.host}`, observedAt: at, notes: [`not running${s.contextTokens ? ` · set up for ${tokensLabel(s.contextTokens)}` : ''}`, 'local · no quota'] };
  const facts = [
    s.model ? `${s.model}${s.loaded === false ? ' (not loaded)' : ' loaded'}` : undefined,
    s.context ? `${tokensLabel(s.context)}${s.contextTokens ? ` of ${s.contextTokens.toLocaleString('en-US')} set up` : ''}` : undefined,
    s.decodeTokensPerSecond !== undefined ? `${s.decodeTokensPerSecond} tokens/s on its last reply` : undefined,
    s.vramUsedMib !== undefined && s.vramTotalMib ? `VRAM ${gib(s.vramUsedMib)} of ${gib(s.vramTotalMib)}` : undefined,
  ].filter((x): x is string => !!x);
  return { ...base, state: 'observed', source: `${s.label} at ${s.host}`, observedAt: at, notes: ['local · no quota', `running${facts.length ? ` · ${facts.join(' · ')}` : ''}`, ...(s.contextShort ? [contextShortText(s)] : [])] };
}

/**
 * An endpoint's row before its first reading has come back (wave 5 P2, 2026-11-05): on Windows a probe of a closed loopback
 * port takes about two seconds, the same as the wait here, so the first read often misses it. The row is still listed
 * ("no quota · not read yet") so the Local servers block in the rail shows, and its own poll reads the state.
 */
export function pendingUsageRow(e: { id: string; label?: string; baseUrl?: string }, first: boolean): LocalUsageRow {
  const label = e.label ?? e.id, host = (() => { try { return e.baseUrl ? new URL(e.baseUrl).host : undefined; } catch { return undefined; } })();
  const name = `${runtimeLabel('local')} · ${label}`;
  return { id: first ? 'local' : `local-${e.id}`, name, platform: name, windows: [], ...(host ? { scope: `The model server at ${host}` } : {}), state: 'unknown', source: `${label}${host ? ` at ${host}` : ''}`,
    notes: ['not read yet: the server did not answer within two seconds', 'local · no quota'], local: { kind: 'server', endpoint: e.id } };
}

/** What the endpoint rows read (server/local/servers.ts LocalServers). */
export interface EndpointStates { list(): Array<{ id: string; label?: string; baseUrl?: string }>; state(id: string): Promise<LocalServerState> }

export class LocalUsage {
  private last?: { at: number; row: LocalUsageRow };
  private pending?: Promise<LocalUsageRow>;
  /** hermes (WP11b): where the adapter keeps Hermes' last report, its model address, and whether a Hermes agent exists. */
  /** servers (WP11c): with it, one row per endpoint; without it, the one Strata row as before. */
  constructor(private readonly cfg: () => { strataUrl: string; keyEnv: string; configured?: boolean; hermesModelUrl?: string } | undefined, private readonly inUse: () => boolean = () => false, private readonly env: NodeJS.ProcessEnv = process.env, private readonly hermes?: { dataDir: string; inUse: () => boolean }, private readonly servers?: EndpointStates) {}

  /** The endpoint rows (WP11c), or the one Strata row when no endpoint states are given. A read never waits more than two seconds. */
  async rows(now = Date.now()): Promise<LocalUsageRow[]> {
    if (!this.servers) { const r = await this.row(now); return r ? [r] : []; }
    if (!this.cfg() || !this.shown()) return [];
    const eps = this.servers.list();
    // a read that outlasts the wait still lands, so the next poll has it
    const read = Promise.all(eps.map((e, i) => this.servers!.state(e.id).then(s => endpointUsageRow(s, i === 0), () => undefined)))
      .then(rows => { const kept = rows.filter((r): r is LocalUsageRow => !!r); this.lastRows = kept; return kept; });
    const timeout = new Promise<undefined>(r => setTimeout(() => r(undefined), WAIT_MS).unref?.());
    const rows = await Promise.race([read, timeout]);
    return rows ?? this.lastRows ?? eps.map((e, i) => pendingUsageRow(e, i === 0));
  }
  private lastRows?: LocalUsageRow[];

  /** Shown when a Local · Hermes agent exists or Hermes' model address was set in data/config.json. */
  hermesRow(): LocalUsageRow | undefined {
    const c = this.cfg(); if (!this.hermes || !(this.hermes.inUse() || c?.hermesModelUrl)) return undefined;
    return hermesUsageRow(readHermesUsage(this.hermes.dataDir), c?.hermesModelUrl);
  }

  /** Shown when Local was set up in data/config.json or a Local agent exists; otherwise there is no row. */
  shown(): boolean { const c = this.cfg(); return !!c && (c.configured === true || this.inUse()); }

  async row(now = Date.now()): Promise<LocalUsageRow | undefined> {
    const c = this.cfg(); if (!c || !this.shown()) return undefined;
    if (this.last && now - this.last.at < KEEP_MS) return this.last.row;
    let e; try { e = localEndpoint(c.strataUrl, c.keyEnv, this.env); } catch (error) { return localUsageRow(c.strataUrl, { error: (error as Error).message, at: new Date(now).toISOString() }); }
    this.pending ??= readStatus(e).then(s => localUsageRow(e.host, s), (error: Error) => localUsageRow(e.host, { error: /not running/.test(error.message) ? notRunning(e) : error.message, at: new Date().toISOString() }))
      .then(row => { this.last = { at: Date.now(), row }; return row; }).finally(() => { this.pending = undefined; });
    const timeout = new Promise<undefined>(r => setTimeout(() => r(undefined), WAIT_MS).unref?.());
    return (await Promise.race([this.pending, timeout])) ?? this.last?.row;
  }

  /** The report with the Local row added at the end (the status bar and Usage and limits). */
  async withRow<T extends { crew: Array<Omit<CrewUsage, 'callsign'> & { callsign?: CrewUsage['callsign'] }> }>(report: T): Promise<T> {
    const rows = [...await this.rows(), this.hermesRow()].filter((r): r is LocalUsageRow => !!r);
    return rows.length ? { ...report, crew: [...report.crew.filter(r => r.id !== 'local' && !r.id.startsWith('local-')), ...rows] } : report;
  }
  /** The same for the navigation's connected list. */
  async withAgent<T extends { agents: ConnectedAgentUsage[] }>(report: T): Promise<T> {
    const rows = [...await this.rows(), this.hermesRow()].filter((r): r is LocalUsageRow => !!r); if (!rows.length) return report;
    const agents = rows.map(({ platform: _p, ...agent }) => { void _p; return agent; });
    return { ...report, agents: [...report.agents.filter(a => a.id !== 'local' && !a.id.startsWith('local-')), ...agents] };
  }
}

import { createHash } from 'node:crypto';
import path from 'node:path';
import type { TeamService } from '../orchestration/teams.js';
import type { Project, SessionRecord } from '../../shared/types.js';
import type { ManagedSession } from '../../shared/unified.js';
import type { UsageAnalytics, UsageFact } from '../../shared/usage-analytics.js';
import { accumulate, localDay } from '../../shared/usage-analytics.js';
import { TOKEN_FIELDS, TOKEN_RUNTIMES, dayOf, fromSessions, type TokenDayRuntime, type TokenUsageReport } from '../../shared/usage-tokens.js';

/** Keep only identifiers. In particular a transcript's cwd is resolved in memory, never copied into a usage row. */
export const usageId = (v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9_.:-]{1,140}$/.test(v) ? v : undefined;
export const modelId = (v: unknown) => typeof v === 'string' && /^\w[\w.+:/-]{0,139}(?:\[1m\])?$/i.test(v) && !/^[a-z]:\/|\.\.|:\/\//i.test(v) ? v : undefined;
export const stampId = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 24);
export const nativeKey = (runtime: string, id: string) => stampId(runtime + ':' + id.toLowerCase());

export interface NativeSample extends TokenDayRuntime {
  day: string;
  at?: number;
  projectId?: string;
  model?: string;
  turn?: string;
  response?: string;
}
export interface NativeFile {
  runtime: 'claude' | 'codex';
  native: string;
  worker: boolean;
  samples: readonly NativeSample[];
}
export interface ActionStamp extends UsageFact {
  native?: string;
  turn?: string;
  start?: number;
  end: number;
}
export interface Attribution {
  projects: readonly Pick<Project, 'id' | 'rootPath' | 'repo' | 'name'>[];
  recorded?: readonly Pick<SessionRecord, 'provider' | 'providerSessionId' | 'projectId'>[];
  sessions?: readonly Pick<ManagedSession, 'id' | 'provider' | 'agentId' | 'binding' | 'projectId' | 'cwd'>[];
  participants?: Array<{ sessionId: string; participantId?: string; name: string; slot?: number; teamId: string; team: string; projectId?: string; root?: string }>;
}

/** Team identities and earlier bindings already held by the service. Never read a transcript or run git here. */
export function usageParticipants(teams?: Pick<TeamService, 'team' | 'members'>): Attribution['participants'] {
  if (!teams) return [];
  const participants: NonNullable<Attribution['participants']> = [];
  for (const teamId of new Set(teams.members().map(m => m.teamId))) {
    const team = teams.team(teamId);
    for (const p of team.participants) {
      const label = { participantId: p.id, name: p.handle, slot: p.color, teamId, team: team.name };
      participants.push({ ...label, sessionId: p.sessionId, projectId: team.projectId, root: p.workRoot?.path });
      for (const old of p.formerSessions ?? []) participants.push({ ...label, sessionId: old.sessionId, projectId: old.projectId, root: old.worktree?.path });
    }
  }
  return participants;
}

const canonical = (dir: string) => path.win32.normalize(dir).replace(/\\+$/, '').toLowerCase();
export function projectLookup(source: Attribution) {
  const roots = new Map<string, Set<string>>();
  const add = (dir?: string, id?: string) => {
    if (!dir || !id || !path.win32.isAbsolute(dir)) return;
    const root = canonical(dir);
    if (!roots.has(root)) roots.set(root, new Set());
    roots.get(root)!.add(id);
  };
  for (const p of source.projects) {
    add(p.rootPath, p.id);
    add(p.repo?.rootPath, p.id);
    add(p.repo?.worktreePath, p.id);
  }
  for (const m of source.participants ?? []) add(m.root, m.projectId);
  return (cwd: unknown): string | undefined => {
    if (typeof cwd !== 'string' || cwd.length > 2048 || !path.win32.isAbsolute(cwd)) return undefined;
    let key = canonical(cwd);
    while (key) {
      const matches = roots.get(key);
      if (matches) return matches.size === 1 ? matches.values().next().value : undefined;
      const end = key.lastIndexOf('\\');
      if (end < 0) break;
      key = key.slice(0, end);
    }
    return undefined;
  };
}

type Json = Record<string, unknown>;
const numeric = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;
const isDay = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v);
export function sampleOf(v: unknown): NativeSample | undefined {
  if (!v || typeof v !== 'object') return;
  const o = v as Json;
  if (!isDay(o.day) || !numeric(o.turns) || !numeric(o.counted)) return;
  const row: NativeSample = { day: o.day, turns: o.turns, counted: o.counted };
  if (numeric(o.at)) row.at = o.at;
  for (const k of ['projectId', 'turn', 'response'] as const) if (usageId(o[k])) row[k] = usageId(o[k]);
  if (modelId(o.model)) row.model = modelId(o.model);
  for (const k of TOKEN_FIELDS) if (numeric(o[k])) row[k] = o[k];
  return row;
}

export function actionOf(v: unknown): ActionStamp | undefined {
  const sample = sampleOf(v);
  if (!sample) return;
  const o = v as ActionStamp;
  if (!TOKEN_RUNTIMES.includes(o.runtime) || !usageId(o.actionId) || !numeric(o.end)) return;
  const out: ActionStamp = { ...sample, actionId: o.actionId, runtime: o.runtime, end: o.end };
  for (const k of ['native', 'sessionId', 'agentId', 'teamId', 'runId', 'taskId'] as const) if (usageId(o[k])) out[k] = o[k];
  if (o.swarm === true) out.swarm = true;
  if (numeric(o.start)) out.start = o.start;
  if (o.localRuntime === 'strata' || o.localRuntime === 'hermes') {
    out.localRuntime = o.localRuntime;
    out.local = { [o.localRuntime]: 1 };
  }
  out.hour = new Date(o.end).getHours();
  return out;
}

function append<T>(map: Map<string, T[]>, key: string, value: T) {
  const items = map.get(key);
  if (items) items.push(value);
  else map.set(key, [value]);
}

function unique<T>(items: T[]): T | undefined {
  return items.length === 1 || (items.length > 1 && items.every(t => t === items[0])) ? items[0] : undefined;
}

/** A lookup by observation time must not walk every action of a long-running session for every response.
 * The prefix with the latest end is the candidate. A second live interval makes the observation ambiguous. */
function actionTimeline(items: ActionStamp[]) {
  const starts = items.sort((a, b) => a.start! - b.start!);
  const latest: ActionStamp[] = [], overlap: number[] = [];
  let best: ActionStamp | undefined, second = -1;
  for (const item of starts) {
    if (!best || item.end > best.end) { second = best?.end ?? -1; best = item; }
    else second = Math.max(second, item.end);
    latest.push(best);
    overlap.push(second);
  }
  return (at: number) => {
    let lo = 0, hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid]!.start! <= at) lo = mid + 1;
      else hi = mid;
    }
    return lo && latest[lo - 1]!.end >= at && overlap[lo - 1]! < at ? latest[lo - 1] : undefined;
  };
}

/** Fold observation metadata into the report. Only an exact turn or one unambiguous overlapping managed action
 * carries task identity. A shared conversation alone is never evidence for a particular task. */
// Keep only unlinked hourly totals between reads. A native action can require
// exact timestamps, so always match those sessions from the original observations.
const hourlyCache = new WeakMap<readonly NativeSample[], { scope: string; rows: UsageFact[] }>();
export function invalidateHours(samples: readonly NativeSample[]) { hourlyCache.delete(samples); }

export function analyticsReport(report: TokenUsageReport, actions: readonly ActionStamp[], native: Iterable<NativeFile>, source: Attribution, incomplete = false): UsageAnalytics {
  const now = Date.parse(report.checkedAt), today = dayOf(now), first = localDay(now, -89);
  const projects = Object.fromEntries(source.projects.map(p => [p.id, p.name]));
  const teams = Object.fromEntries((source.participants ?? []).map(p => [p.teamId, p.team]));
  const participants: UsageAnalytics['participants'] = Object.create(null);
  const owners = new Map<string, string[]>(), mapped = new Map<string, string[]>(), sessions = new Map<string, string>();
  // The same team participant can have several sessions across project bindings. Resolve only
  // unambiguous identities, with an explicit persistent agent taking precedence over a legacy alias.
  const aliases = new Map<string, string[]>();
  for (const p of source.participants ?? []) {
    if (p.participantId) append(aliases, p.sessionId, 'participant:' + p.teamId + ':' + p.participantId);
  }
  for (const [id, keys] of aliases) {
    const key = unique(keys);
    if (key) sessions.set(id, key);
  }
  for (const s of source.sessions ?? []) {
    const id = s.agentId ?? sessions.get(s.id) ?? s.id;
    sessions.set(s.id, id);
    if (!s.binding.nativeId) continue;
    const key = nativeKey(s.provider, s.binding.nativeId);
    append(owners, key, id);
    if (s.projectId) append(mapped, key, s.projectId);
  }
  const ambiguous = new Set<string>();
  for (const p of source.participants ?? []) {
    const id = sessions.get(p.sessionId) ?? p.sessionId;
    const old = participants[id];
    if (old && (old.name !== p.name || old.slot !== p.slot)) ambiguous.add(id);
    participants[id] = { name: p.name, slot: p.slot };
  }
  for (const id of ambiguous) delete participants[id];
  for (const r of source.recorded ?? []) if (r.providerSessionId && r.projectId) append(mapped, nativeKey(r.provider, r.providerSessionId), r.projectId);

  const facts: UsageFact[] = [], costs: UsageAnalytics['costs'] = [];
  const links = new Map<string, ActionStamp[]>(), exact = new Map<string, ActionStamp[]>();
  for (const a of actions) {
    if (a.day < first || a.day > today) continue;
    const { native: id, start, end, turn, ...row } = a;
    if (row.sessionId) row.agentId ??= sessions.get(row.sessionId) ?? row.sessionId;
    if (!fromSessions(a.runtime)) { facts.push(row); continue; }
    if (a.reportedCostUsd !== undefined) costs.push({ ...row, reportedCostUsd: a.reportedCostUsd });
    if (!id) continue;
    if (turn) append(exact, id + ':' + turn, a);
    if (start !== undefined && start <= end) append(links, id, a);
  }
  const timelines = new Map([...links].map(([id, items]) => [id, actionTimeline(items)]));
  const linked = new Set(actions.map(a => a.native));
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  for (const file of native) {
    const id = file.native, owner = unique(owners.get(id) ?? []), project = unique(mapped.get(id) ?? []);
    const scope = !linked.has(id) && file.samples.length > 64 ? JSON.stringify([id, file.runtime, file.worker, owner, project, first, today, zone]) : undefined;
    const cached = scope && hourlyCache.get(file.samples);
    if (cached && cached.scope === scope) {
      for (const row of cached.rows) facts.push({ ...row });
      continue;
    }
    const times = timelines.get(id);
    const hourly = new Map<string, UsageFact>();
    const models = new Map<string, string | undefined>();
    for (const s of file.samples) if (s.turn && s.model) {
      if (models.has(s.turn) && models.get(s.turn) !== s.model) models.set(s.turn, undefined);
      else models.set(s.turn, s.model);
    }
    for (const sample of file.samples) {
      const { at, turn } = sample;
      if (sample.day < first || sample.day > today) continue;
      const match = turn ? exact.get(id + ':' + turn) : undefined;
      const timed = at === undefined ? undefined : times?.(at);
      const action = file.worker ? undefined : match ? unique(match) :
        turn && timed?.turn && timed.turn !== turn && file.runtime === 'codex' ? undefined : timed;
      const agent = action?.sessionId ? action.agentId ?? sessions.get(action.sessionId) ?? action.sessionId : owner;
      const hour = at === undefined ? undefined : new Date(at).getHours();
      const projectId = action?.projectId ?? sample.projectId ?? project;
      const model = sample.model ?? (turn && models.get(turn)) ?? action?.model;
      // Compute the grouping key before allocating a row. The values in these
      // positions are validated identifiers, never free-form text.
      let mask = 0;
      for (const field of TOKEN_FIELDS) mask = mask * 2 + Number(sample[field] !== undefined);
      const balanced = sample.total === (sample.input ?? 0) + (sample.cacheRead ?? 0) + (sample.cacheWrite ?? 0) + (sample.output ?? 0);
      const key = [sample.day, hour, projectId, agent, action?.actionId, model, mask, balanced].join('|');
      const held = hourly.get(key);
      if (held) { accumulate(held, sample); continue; }
      const { response: _response, at: _at, turn: _turn, ...counts } = sample;
      const row: UsageFact = {
        ...counts, runtime: file.runtime, sessionId: id, worker: file.worker || undefined,
        hour, projectId, agentId: file.worker ? undefined : agent, model,
        actionId: action?.actionId, teamId: action?.teamId, runId: action?.runId, taskId: action?.taskId, swarm: action?.swarm,
      };
      // Collapse responses at the requested resolution before crossing into the renderer. Preserve missing
      // field combinations so incomplete counts can never be priced by borrowing a neighbour's cache report.
      hourly.set(key, row);
      facts.push(row);
    }
    if (scope) hourlyCache.set(file.samples, { scope, rows: [...hourly.values()].map(row => ({ ...row })) });
  }

  // The daily report remains authoritative, even after a downgrade, lost detail, a cap or a partial replay.
  // Never infer an hour or owner from a neighbouring observation. A corrupt group falls back as a whole.
  const groups = new Map<string, UsageFact[]>();
  for (const r of facts) append(groups, r.day + r.runtime, r);
  const rows: UsageFact[] = [];
  const gaps = new Set<string>();
  for (const { day, runtimes } of report.rows) for (const runtime of TOKEN_RUNTIMES) {
    const truth = runtimes[runtime];
    if (!truth) continue;
    const list = groups.get(day + runtime) ?? [];
    const totals: TokenDayRuntime = { turns: 0, counted: 0 };
    for (const r of list) accumulate(totals, r);
    const rest: UsageFact = { day, runtime, legacy: true, turns: truth.turns - totals.turns, counted: truth.counted - totals.counted };
    let invalid = rest.turns < 0 || rest.counted < 0;
    for (const k of TOKEN_FIELDS) {
      const n = Math.round(((truth[k] ?? 0) - (totals[k] ?? 0)) * 1e6) / 1e6;
      if (n < 0 || (truth[k] === undefined && totals[k] !== undefined)) invalid = true;
      if (n > 0 || (truth[k] !== undefined && totals[k] === undefined)) rest[k] = n;
    }
    for (const k of ['strata', 'hermes'] as const) {
      const n = (truth.local?.[k] ?? 0) - (totals.local?.[k] ?? 0);
      if (n < 0) invalid = true;
      if (n > 0) (rest.local ??= {})[k] = n;
    }
    if (invalid) {
      rows.push({ day, runtime, ...truth, legacy: true });
      gaps.add(day);
      continue;
    }
    rows.push(...list);
    if (rest.turns || rest.counted || TOKEN_FIELDS.some(k => rest[k] !== undefined)) {
      rows.push(rest);
      gaps.add(day);
    }
  }
  return { report, today, zone: Intl.DateTimeFormat().resolvedOptions().timeZone, facts: rows, projects, participants, teams, costs, gaps: gaps.size,
    indexing: Object.values(report.sources ?? {}).some(s => !!s.reading), incomplete };
}

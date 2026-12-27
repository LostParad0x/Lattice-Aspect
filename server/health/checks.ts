import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import type { NewsService, NewsStatus } from '../home/news.js';
import { NEWS_LIMITS, hostOf } from '../home/news.js';
import type { ProviderRegistry } from '../providers/index.js';
import type { AgentService } from '../agents/service.js';
import type { OrchestrationService } from '../orchestration/service.js';
import type { VaultService } from '../vault.js';
import type { PauseControl } from '../pause/control.js';
import type { SystemService, ResourceReading } from '../system/service.js';
import type { RemoteAccess } from '../remote/devices.js';
import { leaseReporter } from '../system/leases.js';
import { claudeAppIndexProblem } from '../agents/transcripts.js';
import { isLegacyInstall } from '../config/origin.js';
import { FALLBACK_SHOWN_MS, runtimesReporter } from '../agents/managed/runtimes.js';
import { antigravityPaths, type AntigravityPaths } from '../agents/managed/antigravity-settings.js';
import { AGY_CONTRACT, agyVersion } from '../agents/managed/antigravity.js';
import { codexContractChecks, codexTurnUses } from '../agents/managed/codex-contract.js';
import { GROK_CONTRACT, grokVersion } from '../agents/managed/grok.js';
import { CLAUDE_CONTRACT } from '../agents/managed/claude.js';
import { bundledClaudeBinary, claudeSdkBuild, selectClaudeBinary } from '../agents/managed/claude-preflight.js';
import { checksSaid, runtimeVersions } from '../agents/managed/runtime-versions.js';
import { runtimeJobs } from '../agents/managed/runtime-job.js';
import { defaultPlaces, detectAgents, probeGateway, type Places } from '../platform/agent-detect.js';
import { claudeStatusLineSetup } from '../platform/usage.js';
import { GATEWAY_STATUS_FRESH_MS, contractStamp, gatewayStatusFile, readGatewayStatus, type GatewayStatus } from '../mcp-gateway/status.js';
import { pidAlive, readUpdateMarker, updateMarkerFile, type UpdateMarker } from '../mcp-gateway/updating.js';
import { gatewayBackendFile, readBackendState, type BackendState } from '../mcp-gateway/backend-state.js';
import { PAUSE_LEVEL_LABEL, type PauseStatus } from '../../shared/pause.js';
import type { LeaseReport } from '../../shared/leases.js';
import type { ProviderUsage } from '../../shared/orchestration.js';
import type { RuntimeKey, RuntimeRow, RuntimesReport } from '../../shared/runtimes.js';
import type { StoredSignInReport, StoredSignInStatus } from '../../shared/usage-signin.js';
import type { HealthCheck, HealthFinding } from './service.js';
import type { ModuleId } from '../../shared/modules.js';
import { keyFindings, keyNotices, type KeyNotice } from './keys.js';
import { folderAccessFinding, folderAccessReport, type FolderAccessReport } from '../lib/folder-access.js';
import { buildFacts, type BuildFacts } from '../system/build-records.js';

/**
 * The checks of the health list (upgrade plan 1.7, 2026-11-10; service.ts runs them, shared/health.ts is the list).
 * Each asks the code that already knows the fact and adds no detector of its own: the news reader's last result per
 * source, the runtimes report and each adapter's own version rule, the gateway probe that Set up agents uses, the usage
 * report, the vault service, the pause control, the lease module, the install's marker, the System panel's disk reading.
 * None signs in, starts a turn, sends anything or opens a credential. The only processes a check may start are the
 * `--version` runs the runtimes report already makes (one at a time, each with a limit of 10 or 20 seconds that ends
 * it, each answer kept for minutes), and Claude's is not asked at all here: its command line alone holds the service's
 * event loop for most of a second.
 */

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, GB = 1024 ** 3;

/** How long ago, in words: 40 s, 12 min, 3.5 h, 4 days. */
export function ago(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  return s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : s < 2 * 86_400 ? `${(s / 3600).toFixed(1).replace(/\.0$/, '')} h` : `${Math.round(s / 86_400)} days`;
}
const since = (iso: string | null | undefined, now: number): string => (iso && Number.isFinite(Date.parse(iso)) ? `${ago(now - Date.parse(iso))} ago` : 'at a time that is not known');
/** A time of day on this PC's clock: 14:05, 14:05 tomorrow, or with its date further out. */
const clock = (ms: number, now: number): string => {
  const d = new Date(ms), p = (x: number) => String(x).padStart(2, '0'), hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const day = (t: Date) => `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`, tomorrow = new Date(now + DAY);
  return day(d) === day(new Date(now)) ? hm : day(d) === day(tomorrow) ? `${hm} tomorrow` : `${day(d)} ${hm}`;
};
const gb = (bytes: number): string => `${(bytes / GB).toFixed(bytes < 10 * GB ? 1 : 0)} GB`;
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'source';

/**
 * What the gateway's own files say, without touching its port: where it should listen, whether it was ever set up here,
 * its published status, and whether the process that wrote that status is still there.
 */
export interface GatewayFiles {
  port: number; setUp: boolean; status?: GatewayStatus; writerAlive?: boolean; contracts: string;
  /** This service's own port, and what the gateway says about reading from it (backend-state.ts), with whether its writer is still there. */
  servicePort?: number; backend?: BackendState; backendWriterAlive?: boolean;
}
/** live: the live reading through each tool's own sign-in (Settings › Usage) as its report says, when one is held. */
export interface UsageFacts { providers: ProviderUsage[]; installed: { claude: boolean; codex: boolean }; statusLineSeenAt?: string; codexAccountOn: boolean; live?: Partial<Record<'claude' | 'codex', LiveReading>> }
export type LiveReading = Pick<StoredSignInStatus, 'on' | 'tool' | 'state' | 'reason' | 'via'>;

/** Where each check gets its fact. Tests hand in fixtures; the service hands in its own services (contextSources). */
export interface HealthSources {
  releaseInstall?: boolean;
  now(): number;
  news(): NewsStatus;
  runtimes(): Promise<RuntimesReport>;
  gatewayAnswers(): Promise<boolean>;
  gatewayFiles(): GatewayFiles;
  usage(): UsageFacts;
  /** unlisted: the startup comparison of a Trusted agent's unfinished turn gave up (vault/direct-writes.ts unlisted). */
  vault(): { path: string | null; available: boolean; unlisted?: { at: string; sentence: string } };
  pause(): Pick<PauseStatus, 'level' | 'since' | 'by'>;
  leases(): Promise<LeaseReport>;
  updateMarker(): { file: string; marker?: UpdateMarker };
  /** Writes and removes one small file in the data folder; throws when it cannot. */
  writeProbe(): void;
  disk(): ResourceReading['disk'];
  /** The path of a .git folder in the user's home folder, when there is one. */
  homeGit(): string | undefined;
  /** Who else can open the app's folders (lib/folder-access.ts), on the real service only; undefined elsewhere. */
  folderAccess(): Promise<FolderAccessReport | undefined>;
  /** Why the Claude desktop app's conversations cannot be told apart, when that app is here and its index is not. */
  claudeAppIndex(): string | undefined;
  remoteDoor(): { enabled: boolean; listening: boolean; port: number; error?: string };
  /** The modules that are switched on but did not start this run (upgrade plan 5.2), each with why. */
  modulesFailed?(): Array<{ id: ModuleId; label: string; reason: string }>;
  /** Since when Agentic OS's starter has left an agent's start unanswered and is kept, its starts going the usual way
   * (runtime-job.ts wedgedSince; third review of the spawn package, 7); undefined when it has not. */
  starter?(): string | undefined;
  /** The build this process loaded at its start and the manifest in its dist now (Issues and Releases A2,
   * system/build-records.ts buildFacts). Absent: the Build check is not listed. */
  build?(): BuildFacts;
  /** This data folder reads as a new install (config/origin.ts), not an earlier one: a build with no manifest is then no
   * fault (a copy built for someone else), while an earlier install's unstamped build is still flagged (review F4). */
  newInstall?(): boolean;
}

// ---------------------------------------------------------------- news

function newsFindings(s: HealthSources): HealthFinding[] {
  const n = s.news(), now = s.now();
  if (!n.enabled) return [{ state: 'ok', sentence: 'AI news is off, so no source is read.' }];
  if (!n.fetchedAt) return [{ state: 'unknown', sentence: 'The news sources haven’t been read yet, so their state isn’t known.', fix: 'They’re read a few seconds after Lattice Aspect starts. Check again in a minute.' }];
  const out: HealthFinding[] = [];
  // not while a read is under way: after a night closed, the cache is old for the first seconds of a start; nor while
  // every source's host has asked the reader to wait
  const held = (f: NewsStatus['feeds'][number]) => !!f.slowedBy && Date.parse(f.retryAt ?? '') > now;
  // how old the last read may be: three schedules, and never under two hours
  const span = Math.max(3 * n.refreshMinutes * MIN, 2 * HOUR);
  const late = !n.refreshing && !(n.feeds.length && n.feeds.every(held)) && now - Date.parse(n.fetchedAt) > span;
  if (late) out.push({ part: 'reader', title: 'News reader', state: 'warning', sentence: `The news was last read ${since(n.fetchedAt, now)}, but it should be read every ${n.refreshMinutes} min.`, fix: 'Restart Lattice Aspect. The news reader runs on its timer.' });
  for (const f of n.feeds) {
    const part = slug(f.name), title = `News: ${f.name}`;
    // a source waiting for its host (a 429, or the host's stated budget) that shows headlines read within that span is the
    // reader pacing itself as asked: fine; a warning only past the span or with nothing to show
    const fresh = !!f.fetchedAt && f.count > 0 && now - Date.parse(f.fetchedAt) <= span;
    const retry = Date.parse(f.retryAt ?? '');
    const next = Number.isFinite(retry) && retry > now ? `at ${clock(retry, now)}` : 'due now';
    const shown = f.fetchedAt && f.count ? `showing what it read ${since(f.fetchedAt, now)}` : f.fetchedAt ? `nothing it read ${since(f.fetchedAt, now)} is from the last ${NEWS_LIMITS.keepDays} days` : 'nothing read from it yet';
    if (f.slowedBy) {
      // a 429 is the host asking for fewer requests, not a dead feed: the reader waits as asked and keeps what it read
      out.push({ part, title, state: fresh ? 'ok' : 'warning', sentence: `${f.name}: asked to slow down by ${f.slowedBy}; next try ${next}; ${shown}.`, ...(fresh ? {} : { fix: `Nothing to do. The reader waits, then tries ${f.slowedBy} again automatically.` }) });
    } else if (f.error) {
      // a refused read keeps the last items, so one bad read is a warning; a source with no good read for a day has failed
      const stale = !f.fetchedAt || now - Date.parse(f.fetchedAt) > DAY;
      out.push({ part, title, state: stale ? 'failing' : 'warning', sentence: `${f.name} gave nothing at the last read (${f.error.replace(/\.+$/, '')}); its last good read was ${f.fetchedAt ? since(f.fetchedAt, now) : 'never'}.`, fix: f.kind === 'page' ? 'Open its page to see whether it moved. To change it, remove it in Connections and add it again.' : 'Open its feed address to see whether it still answers. To change it, remove it in Connections and add it again.' });
    } else if (f.retryAt) {
      // left for a later round to keep within its host's stated budget: nothing was refused
      const host = hostOf(f.url);
      out.push({ part, title, state: fresh ? 'ok' : 'warning', sentence: `${f.name}: left for a later read to keep within ${host}’s request limit; next read ${next}; ${shown}.`, ...(fresh ? {} : { fix: `Nothing to do. The reader tries again as soon as ${host} allows.` }) });
    } else if (!f.count) {
      out.push({ part, title, state: 'warning', sentence: `${f.name} answered but gave no headline from the last ${NEWS_LIMITS.keepDays} days.`, fix: f.kind === 'page' ? 'Its page may have changed. Check its headline path in Connections.' : 'Check that its feed is still published. To change it, remove it in Connections and add it again.' });
    } else out.push({ part, title, state: 'ok', sentence: `${f.name}: ${plural(f.count, 'headline')}, read ${since(f.fetchedAt, now)}.` });
  }
  return out.length ? out : [{ state: 'ok', sentence: 'AI news is on with no source configured.' }];
}

// ---------------------------------------------------------------- runtimes

const RUNTIME_WORD: Record<RuntimeKey, string> = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok CLI', cursor: 'Cursor (removed)', antigravity: 'Antigravity CLI (agy)', opencode: 'OpenCode ACP', 'local-strata': 'Local · Strata', 'local-hermes': 'Local · Hermes' };
/* No adapter compares versions any more (Codex since 2026-11-10, the others since 2026-11-11): every runtime runs any
 * release, its turns check what they use (the CLI's own help, or Codex's own schema) and read back what it reports, and
 * the record of versions seen says how that went. */
/** A release as the record of versions seen keys it, from what `--version` printed (each adapter's own reading; `codex
 * --version` prints "codex-cli 0.167.0", and Codex reports the bare release at initialize). */
const RELEASE_OF: Partial<Record<RuntimeKey, (printed: string) => string | undefined>> = { antigravity: agyVersion, grok: grokVersion, codex: (printed) => /\d+\.\d+\.\d+[^\s)]*/.exec(printed)?.[0] };
/** How long the first turn on a release stays in the list, as information. */
const FIRST_TURN_SHOWN_MS = 7 * DAY;
/** Who passes each option, by runtime (the adapters' contracts), so a warning names the configurations a missing one affects. */
const USED_BY: Partial<Record<RuntimeKey, Readonly<Record<string, string>>>> = { antigravity: AGY_CONTRACT.usedBy ?? {}, grok: GROK_CONTRACT.usedBy ?? {}, claude: CLAUDE_CONTRACT.usedBy ?? {} };
/** What a runtime's check reads: its help, or for Codex the protocol schema it generates for itself. */
const SOURCE_OF = (key: RuntimeKey): 'help' | 'schema' => (key === 'codex' ? 'schema' : 'help');

/** The first turn on a runtime's newest release, said for a week as information (never something to do). How its checks
 * went comes first and in three ways (review of 2026-11-11: never "passed" for what was not read). */
function firstTurnFinding(r: RuntimeRow, now: number): HealthFinding[] {
  const v = r.seen?.find(x => x.firstTurnAt), name = RUNTIME_WORD[r.key];
  if (!v?.firstTurnAt || now - Date.parse(v.firstTurnAt) > FIRST_TURN_SHOWN_MS) return [];
  return [{ part: `${r.key}-first`, title: `AI tool: ${name}`, state: 'ok', sentence: `First reply from ${name} ${v.version} ${since(v.firstTurnAt, now)}: ${checksSaid(v.checks, SOURCE_OF(r.key))}.` }];
}

/** A turn that could not drive the installed Claude Code before input and ran on the bundled build, said for a week as
 * information (2026-11-11). */
function fallbackFinding(r: RuntimeRow, now: number): HealthFinding[] {
  const v = r.seen?.find(x => x.fallback && now - Date.parse(x.fallback.at) < FALLBACK_SHOWN_MS);
  if (!v?.fallback) return [];
  return [{ part: `${r.key}-fallback`, title: `AI tool: ${RUNTIME_WORD[r.key]}`, state: 'ok', sentence: `Lattice Aspect couldn’t use Claude Code ${v.version}${v.fallback.turns > 1 ? ` for ${plural(v.fallback.turns, 'reply', 'replies')}` : ''} (${v.fallback.reason.replace(/\.+$/, '')}), so the built-in ${v.fallback.ranOn} ran instead, last ${since(v.fallback.at, now)}.` }];
}

/**
 * What the record of versions seen says about the release found here (any release runs since 2026-11-11; Codex since
 * 2026-11-10). Review of 2026-11-11: failing only when turns on it were refused and none has run since; a release whose help
 * (or schema) lacks options no refused turn needed is a warning naming who passes them, with no advice to go back to an
 * earlier install.
 */
function releaseFinding(r: RuntimeRow, report: RuntimesReport, now: number): HealthFinding[] {
  const name = RUNTIME_WORD[r.key], part = r.key, title = `AI tool: ${name}`, source = SOURCE_OF(r.key);
  const found = r.version ? (RELEASE_OF[r.key]?.(r.version) ?? r.version) : undefined;
  // the release found here, or for Claude (its command line is not run here) the one its managed turns last ran on
  const entry = found ? r.seen?.find(v => v.version === found) : r.seen?.[0];
  // Codex's schema check of this service's life, when no turn has recorded one yet (codex-contract.ts)
  const schema = r.key === 'codex' && found && !entry?.checks ? codexContractChecks().find(c => c.version === found) : undefined;
  const checks = entry?.checks ?? (schema ? { result: schema.gaps.length ? 'missing' as const : 'passed' as const, at: schema.at, ...(schema.gaps.length ? { missing: schema.gaps.map(g => g.what) } : {}) } : undefined);
  const out = [...firstTurnFinding(r, now), ...(r.key === 'claude' ? fallbackFinding(r, now) : [])];
  const usedBy = (k: string) => { const who = USED_BY[r.key]?.[k]; return who ? `${k} (${who})` : k; };
  if (entry?.refused && entry.refused.at > (entry.lastTurnAt ?? '')) return [...out, { part, title, state: 'failing', sentence: `${name} ${entry.version}: ${plural(entry.refused.turns, 'message')} refused before anything was sent, the last ${since(entry.refused.at, now)} (${entry.refused.reason.replace(/\s*Nothing was sent\.?$/i, '').replace(/\.+$/, '')}).`, fix: r.key === 'codex' ? 'Updating Codex may bring back what it lacks (npm install -g @openai/codex). The first version that has it again will work.' : r.key === 'claude' ? 'When this version can’t be used, its agents switch to the built-in Claude Code. If that’s refused too, the agent’s settings need something this version no longer has.' : 'Those agents can’t run with their current settings on this version until Lattice Aspect is updated for it. Agents set to Trusted aren’t affected.' }];
  // Codex (second review of 2026-11-11): a gap in what every turn uses (codexTurnUses) refuses every Codex turn, so it is
  // failing from the start and says so; a gap only a reader uses stays a warning
  if (r.key === 'codex' && checks?.result === 'missing' && checks.missing?.length) {
    const uses = codexTurnUses(false), settled = found ? codexContractChecks().find(c => c.version === found) : undefined;
    const scopeOf = (what: string) => /^the (?:request|notification) (S+)/.exec(what)?.[1] ?? what.split(':')[0]!.trim();
    const every = settled ? settled.gaps.filter(g => g.scope === 'schema' || uses.includes(g.scope)).map(g => g.what) : checks.missing.filter(w => { const sc = scopeOf(w); return sc === 'schema' || uses.includes(sc); });
    if (every.length) return [...out, { part, title, state: 'failing', sentence: `${name} ${entry?.version ?? found} is missing something every Codex message needs (${every.join('; ')}). Every Codex message is refused before anything is sent until Codex has it again.`, fix: 'Updating Codex may bring back what it lacks (npm install -g @openai/codex). The first version that has it again will work.' }];
  }
  if (checks?.result === 'missing' && checks.missing?.length) return [...out, { part, title, state: 'warning', sentence: source === 'schema' ? `${name} ${entry?.version ?? found} is missing some things Lattice Aspect uses (${checks.missing.join('; ')}). Only some readings need them (usage, or the requirements check outside the trial), and those are refused. Agents still reply.` : `${name} ${entry?.version ?? found} doesn’t list ${checks.missing.map(usedBy).join(', ')} in its help. A message from a restricted agent that needs one of these is refused before anything is sent. Other messages go through and say what’s missing.`, fix: 'Nothing to do while agents still reply. If a message is refused, this turns red and says which.' }];
  if (r.key === 'antigravity' && !report.nebulaRules.ok) {
    const rules = report.nebulaRules;
    return [...out, { part, title, state: 'warning', sentence: `${name}${found ? ` ${found.slice(0, 40)}` : ''} runs, but its rules for Project Restricted are not in place (${rules.missing.length ? `missing: ${rules.missing.join(', ')}` : rules.problems.join(' ').replace(/\.+$/, '')}).`, fix: 'Add them with the button under System › AI tools.' }];
  }
  const runs = r.key === 'codex' ? 'Any version works if it has what Lattice Aspect uses, and each version is checked for that.' : 'Any version works. Each message checks the options it uses and what the tool reports back.';
  const how = checks ? checksSaid(checks, source) : undefined;
  if (r.key === 'claude') {
    const sdk = claudeSdkBuild();
    if (r.problem) return [...out, { part, title, state: 'failing', sentence: r.problem, fix: 'Point the Claude Code setting at its program or npm entry, or clear it to use the built-in Claude Code. The setting is providers.claudeBinary in data/config.json.' }];
    // an installed build that is not used (a wrapper, or one that cannot run): said, never a silent swap (second review)
    if (r.skipped) return [...out, { part, title, state: 'warning', sentence: `Claude Code was found, but agents use the built-in Claude Code (${sdk.claudeCode ?? 'its own'}) instead: ${r.skipped}.`, fix: 'Point the Claude Code setting at its program (claude.exe) or its npm entry, and the next reply uses it. The setting is providers.claudeBinary in data/config.json.' }];
    return [...out, { part, title, state: 'ok', sentence: `Claude Code was found. Agents run it through Lattice Aspect’s Claude SDK ${sdk.sdk ?? ''} (made with ${sdk.claudeCode ?? 'its own build'}), or the SDK’s built-in Claude Code when it can’t use this one${entry ? `; last used ${entry.version} (${plural(entry.turns, 'reply', 'replies')} here${how ? `, ${how}` : ''})` : ''}. ${runs}` }];
  }
  if (!found) return [...out, { part, title, state: 'unknown', sentence: `${name} was found but didn’t report its version. Its agents can’t reply until it does.`, fix: 'Check again. If it stays, run the tool with --version yourself to see what it prints.' }];
  const history = entry?.firstTurnAt ? `${plural(entry.turns, 'reply', 'replies')} here, the first ${since(entry.firstTurnAt, now)}; ${how ?? 'it said which version it is before any message'}` : schema ? `no reply from this version here yet; ${how} (checked ${since(schema.at, now)})` : `no reply from this version here yet; the first one checks what it needs`;
  return [...out, { part, title, state: 'ok', sentence: `${name} ${found.slice(0, 40)} was found: ${history}. ${runs}` }];
}

function runtimeFinding(r: RuntimeRow, report: RuntimesReport, now: number): HealthFinding | HealthFinding[] | undefined {
  const name = RUNTIME_WORD[r.key], part = r.key, title = `AI tool: ${name}`, used = r.realTurn;
  if (r.localRuntime) {
    if (r.found) return [...firstTurnFinding(r, now), { part, title, state: 'ok', sentence: r.note ?? `${name} is set up.` }];
    return used ? { part, title, state: 'warning', sentence: `${name} isn’t set up now, and ${plural(used.agents, 'agent')} here used it (last ${since(used.at, now)}).`, fix: r.note ?? 'Set it up again under New agent › Local.' } : undefined;
  }
  // Explicitly configured providers.claudeBinary that is unusable: fail closed even when the bundled build exists (J10-20).
  if (r.key === 'claude' && r.problem) {
    return [...firstTurnFinding(r, now), ...fallbackFinding(r, now), { part, title, state: 'failing', sentence: r.problem, fix: 'Point the Claude Code setting at its program or npm entry, or clear it to use the built-in Claude Code. The setting is providers.claudeBinary in data/config.json.' }];
  }
  // Claude with none installed: managed agents run the Agent SDK's bundled build (2026-11-11)
  if (!r.found && r.key === 'claude' && bundledClaudeBinary()) return used || r.seen?.length ? [...fallbackFinding(r, now), { part, title, state: 'ok', sentence: `Claude Code isn’t installed, so agents use the built-in Claude Code (${claudeSdkBuild().claudeCode ?? 'its own'}).` }] : undefined;
  if (!r.found) {
    if (!used) return undefined;
    return { part, title, state: 'failing', sentence: `${name} isn’t on this PC any more, and ${plural(used.agents, 'agent')} here used it (last ${since(used.at, now)}).`, fix: `Install it again. If it’s installed somewhere unusual, set “providers” › “${r.key}Binary” in data/config.json to where it is.` };
  }
  // found with a reason and no version: Cursor's launcher has no complete build beside it
  if (!r.version && r.note && r.key !== 'claude' && !/did not report a version/.test(r.note)) return { part, title, state: 'failing', sentence: r.note, fix: 'Reinstall it, or let it finish updating: run it once yourself in a terminal.' };
  return releaseFinding(r, report, now);
}

async function runtimeFindings(s: HealthSources): Promise<HealthFinding[]> {
  const report = await s.runtimes(), now = s.now();
  const out = report.runtimes.flatMap((r) => runtimeFinding(r, report, now) ?? []);
  return out.length ? out : [{ state: 'ok', sentence: 'No AI tool that runs agents is installed or in use on this PC.' }];
}

// ---------------------------------------------------------------- the MCP gateway and its keys

/**
 * The published status, when it is this gateway's and can be believed: written within the last 12 minutes; or older,
 * with the process that wrote it still there and its port answering at the last look. The second case is a PC that
 * slept: both timers are late by the same night, and a gateway that is still running has not changed what it is.
 */
function currentStatus(g: GatewayFiles, now: number, answers: boolean | undefined): GatewayStatus | undefined {
  if (!g.status || g.status.port !== g.port) return undefined;
  return now - Date.parse(g.status.writtenAt) <= GATEWAY_STATUS_FRESH_MS || (g.writerAlive === true && answers === true) ? g.status : undefined;
}

async function gatewayFindings(s: HealthSources, answered: (answers: boolean) => void): Promise<HealthFinding[]> {
  const g = s.gatewayFiles(), now = s.now();
  // A gateway that said within the last minutes, from a process that is still there, that it runs on this port is
  // running: its port is not knocked on. Each knock is an unauthenticated request the gateway refuses and writes into
  // its audit log, which is for its clients' calls. The port is tried only when the gateway has not said so itself.
  const saidSo = !!g.status && g.status.port === g.port && g.writerAlive === true && now - Date.parse(g.status.writtenAt) <= GATEWAY_STATUS_FRESH_MS;
  const answers = saidSo || await s.gatewayAnswers(), status = currentStatus(g, now, answers);
  answered(answers);
  if (!answers) {
    if (s.releaseInstall && !g.status && !g.backend) return [{ state: 'ok', sentence: 'The MCP gateway module is on. No gateway has connected yet.' }];
    if (!g.setUp && !g.status) return [{ state: 'ok', sentence: 'No MCP gateway is set up on this PC, so there is nothing to reach.' }];
    return [{ state: 'failing', sentence: `The MCP gateway isn’t answering on port ${g.port}, so agents that reach Lattice Aspect through it are cut off.`, fix: 'Start the gateway, then check again.' }];
  }
  if (!status) return [{ state: 'warning', sentence: `The MCP gateway answers on port ${g.port} but doesn’t report its status, so it’s an older version. Its version and when its keys expire can’t be checked.`, fix: 'Restart the gateway once so it runs the installed version.' }];
  if (status.contracts !== g.contracts) return [{ state: 'warning', sentence: 'The MCP gateway and Lattice Aspect are different versions, so some gateway answers can fail (BACKEND_INVALID) until both run the same version.', fix: 'Restart the gateway. If they still differ, Lattice Aspect is the older one: install it again and restart it.' }];
  if (status.codeChanged) return [{ state: 'warning', sentence: `The MCP gateway was updated after it started (${since(status.startedAt, now)}), so it’s still running the older version.`, fix: 'Restart the gateway so it runs the current version.' }];
  return [{ state: 'ok', sentence: `The MCP gateway is running on port ${g.port}, on the same version as Lattice Aspect (started ${since(status.startedAt, now)}).` }];
}

/**
 * Whether the gateway can read from this app (second review of claude/upgrade-sec-reads, item 2): what the gateway says in
 * gateway-backend.json (backend-state.ts) about this service's proof of the delivery key. Since 2026-11-10 the gateway
 * sends its key only after that proof, and this service answers the gateway's reads only with the key, so the two have to
 * match; the gateway runs from the checkout's source and this service from the installed build, and nothing else tells
 * The owner when they do not. The file is advice (anything running as the owner could write it): what it says changes a
 * sentence here, never what is sent. answers: whether the gateway's port answered when the gateway check last looked.
 */
function gatewayReadFindings(s: HealthSources, answers: boolean | undefined): HealthFinding[] {
  const g = s.gatewayFiles(), now = s.now(), b = g.backend;
  if (s.releaseInstall && answers !== true && !g.status && !b) return [{ state: 'ok', sentence: 'No separate MCP gateway has connected to read from this copy of Lattice Aspect.' }];
  if (!g.setUp && !g.status && !b) return [{ state: 'ok', sentence: 'No MCP gateway is set up on this PC.' }];
  if (answers === false) return [{ state: 'unknown', sentence: 'The MCP gateway isn’t answering, so it’s not known whether it can read from Lattice Aspect.' }];
  // believed when it is this gateway's and fresh (it is rewritten every 3 s, or 15 s once proven), or its writer is still there
  const current = b && b.port === g.port && (now - Date.parse(b.checkedAt) <= 2 * MIN || g.backendWriterAlive === true) ? b : undefined;
  const restart = 'Restart the gateway from a PowerShell window in the Lattice Aspect folder: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\\restart-gateway.ps1 (or add --restart-gateway to the next install --restart).';
  if (!current) return [{ state: 'warning', sentence: 'The MCP gateway doesn’t say whether it can read from Lattice Aspect, so it’s an older version. Its tools that read (agents, teams, status, messages) fail with this version. Its tools that write still work.', fix: restart }];
  if (g.servicePort !== undefined && current.backend !== g.servicePort) return [{ state: 'warning', sentence: `The MCP gateway reads from port ${current.backend}, not from Lattice Aspect’s port ${g.servicePort}.`, fix: 'Point the gateway at Lattice Aspect, then restart it. Set AOS_MCP_BACKEND in its start script (see “Local setup” in docs/MCP-GATEWAY.md).' }];
  switch (current.state) {
    case 'proven': return [{ state: 'ok', sentence: `The MCP gateway can read from Lattice Aspect. Both use the same key (checked ${since(current.checkedAt, now)}).` }];
    case 'refused': return [{ state: 'failing', sentence: 'The MCP gateway and Lattice Aspect use different keys, so every gateway tool fails. The key file may have been replaced while Lattice Aspect was running, or the gateway may be using another data folder’s key.', fix: 'Restart Lattice Aspect. It reads data\\mcp\\delivery.key only when it starts. If that doesn’t help, set AOS_MCP_DELIVERY_KEY_FILE in the gateway’s start script to this app’s data\\mcp\\delivery.key, then restart the gateway.' }];
    case 'older': return [{ state: 'warning', sentence: `The MCP gateway last found an older version of Lattice Aspect on its port (${since(current.checkedAt, now)}). It checks again every few seconds.` }];
    case 'unavailable': return [{ state: 'failing', sentence: 'The MCP gateway has no key for Lattice Aspect, so everything it asks for fails.', fix: 'Give the gateway the key, then restart it. Set AOS_MCP_DELIVERY_KEY_FILE in its start script to this app’s data\\mcp\\delivery.key (see docs/MCP-GATEWAY.md).' }];
    default: return [{ state: 'unknown', sentence: `The MCP gateway last found ${current.state === 'silent' ? 'no answer on' : 'nothing listening on'} Lattice Aspect’s port (${since(current.checkedAt, now)}). It checks again every few seconds.` }];
  }
}

/** answers: whether the gateway's port answered when the gateway check last looked (it runs just before this one). */
function gatewayKeyFindings(s: HealthSources, answers: boolean | undefined, notify?: (notices: KeyNotice[]) => void): HealthFinding[] {
  const g = s.gatewayFiles(), now = s.now(), status = currentStatus(g, now, answers);
  if (s.releaseInstall && answers !== true && !g.status && !g.backend) return [{ state: 'ok', sentence: 'No separate MCP gateway has reported keys for this copy of Lattice Aspect.' }];
  if (!g.setUp && !g.status) return [{ state: 'ok', sentence: 'No MCP gateway is set up on this PC, so there are no keys to expire.' }];
  if (!status) return [{ state: 'unknown', sentence: g.status ? `The gateway last shared when its assistants’ keys expire ${since(g.status.writtenAt, now)} and isn’t sharing it now, so the dates aren’t known.` : 'The gateway hasn’t shared when its assistants’ keys expire, so the dates aren’t known. Lattice Aspect never opens the key list itself.', fix: 'Start or restart the gateway on the installed version. It shares only each assistant’s name and key expiry date.' }];
  if (!status.clients) return [{ state: 'unknown', sentence: 'The gateway couldn’t read its key list the last time it looked, so the keys’ expiry dates aren’t known.', fix: 'Check the key list yourself (see docs/MCP-GATEWAY.md). If the file is damaged, every assistant is locked out.' }];
  if (!status.clients.length) return [{ state: 'ok', sentence: 'No assistant has a gateway key.' }];
  notify?.(keyNotices(status.clients, now));
  return keyFindings(status.clients, now);
}

// ---------------------------------------------------------------- usage readings

function usageFindings(s: HealthSources): HealthFinding[] {
  const u = s.usage(), now = s.now(), out: HealthFinding[] = [];
  const each = [
    { id: 'claude' as const, name: 'Claude', on: !!u.statusLineSeenAt, reading: 'the status line reading', switchOn: 'To turn it on, open Settings › Usage › Claude.', stuck: 'It updates after Claude Code’s next reply. If it doesn’t, check that the statusLine entry is still in Claude Code’s settings.json.' },
    { id: 'codex' as const, name: 'Codex', on: u.codexAccountOn, reading: 'the account reading', switchOn: 'To turn it on, open Settings › Usage › Codex.', stuck: 'It only reads while Codex agents here are allowed to use your Codex account. System › Usage and limits says where the figure comes from.' },
  ];
  for (const e of each) {
    if (!u.installed[e.id]) continue;
    const p = u.providers.find((x) => x.provider === e.id), part = e.id, title = `Usage figures: ${e.name}`;
    const state = p?.observedAt ? p.state : 'unavailable';
    // the live reading through the tool's own sign-in, switched on: it is the reading that keeps the figure current, and
    // the two above are neither named as off nor offered (2026-11-10: with it on, this said "the status line reading is off")
    const live = u.live?.[e.id];
    if (live?.on) { out.push({ part, title, ...liveFinding(e.name, live, state, p?.observedAt, now) }); continue; }
    if (state === 'observed') out.push({ part, title, state: 'ok', sentence: `${e.name}’s usage was last reported ${since(p!.observedAt, now)} (${e.reading} is ${e.on ? 'on' : 'off'}).` });
    else if (!e.on) out.push({ part, title, state: 'ok', off: true, sentence: `${e.name} usage reading is off.${state === 'stale' ? ` The last figure is from ${since(p!.observedAt, now)}.` : ''} ${e.switchOn}` });
    // Claude's status line writes only while Claude Code runs: an old figure with it on is not a fault
    else if (e.id === 'claude' && state === 'stale') out.push({ part, title, state: 'ok', sentence: `${e.name}’s usage was last reported ${since(p!.observedAt, now)}. It updates after Claude Code’s next reply, because ${e.reading} is on.` });
    else out.push({ part, title, state: state === 'stale' ? 'warning' : 'unknown', sentence: state === 'stale' ? `${e.name}’s usage figure is from ${since(p!.observedAt, now)} although ${e.reading} is switched on.` : `${e.name} has reported no usage to this PC yet, though ${e.reading} is switched on.`, fix: e.stuck });
  }
  return out.length ? out : [{ state: 'ok', sentence: 'No AI tool that reports its usage is installed here.' }];
}

/** A provider whose live reading through its own sign-in is on: the figure's age, and how the reading's last ask went. */
function liveFinding(name: string, live: LiveReading, state: ProviderUsage['state'], observedAt: string | undefined, now: number): Omit<HealthFinding, 'part' | 'title'> {
  // asked through the tool's own CLI first (Claude, 2026-11-19), then its sign-in
  const reading = live.via === 'cli' ? `live usage through ${live.tool} and its sign-in` : `live usage through ${live.tool}’s sign-in`;
  const failed = live.state === 'failed' ? `its last check failed: ${(live.reason ?? 'no reason was given').replace(/\.+$/, '')}` : undefined;
  if (state === 'observed') return { state: 'ok', sentence: `${name}’s usage was last reported ${since(observedAt, now)} (${reading} is on${failed ? `; ${failed}` : ''}).` };
  const figure = state === 'stale' ? `${name}’s usage figure is from ${since(observedAt, now)}` : `${name} has reported no usage to this PC yet`;
  if (live.state === 'waiting') return { state: 'unknown', sentence: `${figure}, and ${reading} is on. The first figure comes within a minute.` };
  if (live.state === 'paused') return { state: 'unknown', sentence: `${figure}, and ${reading} is on. Nothing is checked while Lattice Aspect is paused.` };
  // nothing to read for now, which is no fault of the reading (the tool is not signed in on this PC, a company sign-in, a
  // store this service does not read, no subscription): unknown, never a warning (2026-11-12)
  if (live.state === 'skipped') return { state: 'unknown', sentence: `${figure}, and ${reading} is on, but there’s nothing to read: ${(live.reason ?? 'there is nothing to read for now').replace(/\.+$/, '')}.` };
  return { state: 'warning', sentence: `${figure} although ${reading} is on${failed ? `, and ${failed}` : ''}.`, fix: 'It’s checked again within five minutes. Settings › Usage shows how each check went.' };
}

// ---------------------------------------------------------------- the rest: each one fact the app already holds

function vaultFindings(s: HealthSources): HealthFinding[] {
  const v = s.vault();
  if (!v.path) return [{ state: 'ok', sentence: 'No notes folder is set up.' }];
  const reached: HealthFinding = v.available ? { state: 'ok', sentence: `Your notes folder can be reached (${v.path}).` } : { state: 'failing', sentence: `Your notes folder can’t be reached (${v.path}), so agents and tools that use your notes can’t read them.`, fix: 'Check that its drive and folder are there. To use another folder, change “vaultPath” in data/config.json and restart Lattice Aspect.' };
  // a Trusted agent's turn that did not finish (the app stopped) whose changes could not be compared at the next start
  // (review of 2026-11-10): said here as well as in the event log, so the status bar's health dot shows it
  if (!v.unlisted) return [reached];
  return [reached, { part: 'direct', title: 'Changes not listed', state: 'warning', sentence: v.unlisted.sentence, fix: `Look over the notes changed since ${v.unlisted.at.slice(0, 16).replace('T', ' ')} (UTC) yourself, in Obsidian or your notes folder’s history. This message shows for a week.` }];
}

function pauseFindings(s: HealthSources): HealthFinding[] {
  const p = s.pause(), now = s.now();
  if (p.level === 'off') return [{ state: 'ok', sentence: 'Lattice Aspect isn’t paused. Work runs as usual.' }];
  return [{ state: 'warning', sentence: `Lattice Aspect is paused (${PAUSE_LEVEL_LABEL[p.level].toLowerCase()}), set ${since(p.since, now)}${p.by ? ` by ${p.by}` : ''}. Nothing new starts.`, fix: 'When work should carry on, end the pause from the pause control in the top bar or the tray menu.' }];
}

async function leaseFindings(s: HealthSources): Promise<HealthFinding[]> {
  const r = await s.leases(), now = s.now();
  if (!r.available) return [{ state: 'unknown', sentence: r.reason }];
  const out: HealthFinding[] = [], label = (l: { label: string; command: string; pid: number | null }) => l.label || l.command || `PID ${l.pid ?? 'unknown'}`;
  const clear = 'The next heavy job to start clears it. To clear it now, run “node scripts/job.mjs release --stale”.';
  if (r.hold?.state === 'lapsed') out.push({ part: 'hold', title: 'Heavy jobs: a pause’s hold', state: 'warning', sentence: `An earlier pause of Lattice Aspect is still holding back heavy jobs (${r.hold.note ?? 'its service is gone'}).`, fix: clear });
  for (const l of r.leases) {
    const held = l.began ? now - Date.parse(l.began) : 0;
    if (l.state !== 'held') out.push({ part: l.id.slice(0, 12), title: 'Heavy jobs: a place nobody uses', state: 'warning', sentence: `“${label(l)}” still holds an ${l.class} place, but ${l.state === 'gone' ? 'its program has ended' : 'its program has stopped responding'}.`, fix: clear });
    else if (l.limitMs && held > l.limitMs) out.push({ part: l.id.slice(0, 12), title: 'Heavy jobs: past its time limit', state: 'warning', sentence: `“${label(l)}” has run for ${ago(held)}, past its ${ago(l.limitMs)} time limit. Other heavy jobs are waiting for it.`, fix: `Check that job (PID ${l.pid ?? 'unknown'}). “node scripts/job.mjs status” lists it. Nothing here stops it.` });
  }
  if (out.length) return out;
  const running = r.leases.length, waiting = r.waiters.length;
  return [{ state: 'ok', sentence: running ? `${plural(running, 'heavy job')} ${running === 1 ? 'is' : 'are'} running (${label(r.leases[0]!)}, for ${ago(r.leases[0]!.began ? now - Date.parse(r.leases[0]!.began) : 0)})${waiting ? `, and ${waiting} waiting` : ''}.` : 'No heavy job is running, and none was left behind.' }];
}

function markerFindings(s: HealthSources): HealthFinding[] {
  const { file, marker } = s.updateMarker(), now = s.now();
  if (!marker) return [{ state: 'ok', sentence: 'No update is in progress, and none was left unfinished.' }];
  if (marker.fresh) return [{ state: 'ok', sentence: `An update is in progress (started ${since(marker.began, now)}). While the app is closed, the gateway answers “updating”.` }];
  return [{ state: 'warning', sentence: `An earlier update left its “updating” note behind (started ${since(marker.began, now)}; ${marker.why ?? 'it’s out of date'}).`, fix: `Delete ${file}. The gateway already ignores it.` }];
}

function dataFolderFindings(s: HealthSources): HealthFinding[] {
  try { s.writeProbe(); return [{ state: 'ok', sentence: 'Lattice Aspect can save to its data folder.' }]; }
  catch (error) { return [{ state: 'failing', sentence: `Lattice Aspect can’t save to its data folder (${String((error as NodeJS.ErrnoException).code ?? (error as Error).message).slice(0, 80)}), so nothing it records is kept.`, fix: 'Check the drive and the folder’s permissions, and that no other program has it open.' }]; }
}

function diskFindings(s: HealthSources): HealthFinding[] {
  const d = s.disk();
  if (!d) return [{ state: 'unknown', sentence: 'Couldn’t measure the data drive.' }];
  const freePercent = d.totalBytes ? (100 * d.freeBytes) / d.totalBytes : 100, words = `${gb(d.freeBytes)} free of ${gb(d.totalBytes)} on ${d.path}`;
  const fix = 'Free up space on that drive. Old saved copies, worktrees and test folders are the usual places to look.';
  if (d.freeBytes < GB) return [{ state: 'failing', sentence: `The data drive is almost full: ${words}.`, fix }];
  if (d.freeBytes < 5 * GB || freePercent < 3) return [{ state: 'warning', sentence: `The data drive is running low: ${words}.`, fix }];
  return [{ state: 'ok', sentence: `${words}.` }];
}

function homeGitFindings(s: HealthSources): HealthFinding[] {
  const found = s.homeGit();
  return found
    ? [{ state: 'warning', sentence: `A .git folder sits in your home folder (${found}), so git treats every folder under it as part of one repository unless the folder has its own.`, fix: 'If you didn’t mean to make that repository, rename or remove it. Tests that work in a TEMP folder under it fail while it’s there.' }]
    : [{ state: 'ok', sentence: 'No .git folder sits in your home folder.' }];
}

function appIndexFindings(s: HealthSources): HealthFinding[] {
  const problem = s.claudeAppIndex();
  return problem ? [{ state: 'warning', sentence: problem, fix: 'Open the Claude desktop app once so it can make its index. If its folder is somewhere unusual, set AGENTIC_OS_CLAUDE_APP_SESSIONS to it and restart.' }] : [{ state: 'ok', sentence: 'The Claude desktop app’s conversations can be told apart, or that app isn’t installed here.' }];
}

function doorFindings(s: HealthSources): HealthFinding[] {
  const d = s.remoteDoor();
  if (!d.enabled) return [{ state: 'ok', sentence: 'Remote access is off.' }];
  if (d.listening) return [{ state: 'ok', sentence: `Remote access is on, on port ${d.port}.` }];
  // no error yet means the door is still opening (or this service has no listener of its own): not a failure
  if (!d.error) return [{ state: 'unknown', sentence: `Remote access is on, but port ${d.port} isn’t open yet.` }];
  return [{ state: 'failing', sentence: `Remote access is on, but it can’t use port ${d.port} (${d.error.replace(/\.+$/, '')}).`, fix: 'Turn remote access off and on again in Settings › Remote access. If that doesn’t help, set AGENTIC_OS_REMOTE_PORT to a free port and restart.' }];
}

/** A module switched on whose service threw while being made is off for this run (upgrade plan 5.2): a warning each, with why. */
function moduleFindings(s: HealthSources): HealthFinding[] {
  const failed = s.modulesFailed?.() ?? [];
  if (!failed.length) return [{ state: 'ok', sentence: 'Every module that is switched on started.' }];
  return failed.map((m) => ({ part: m.id, title: `Module: ${m.label}`, state: 'warning' as const, sentence: `${m.label} is on but didn’t start, so it’s off until Lattice Aspect restarts: ${m.reason.replace(/\.+$/, '')}.`, fix: `Restart Lattice Aspect. If it fails again, switch ${m.label} off in Settings › Modules until what stops it is fixed.` }));
}

/** Agentic OS's starter, one plain line: whether agents' starts wait on it (runtime-starter.ts). */
function starterFindings(s: HealthSources): HealthFinding[] {
  const stuckAt = s.starter?.();
  if (!stuckAt) return [{ state: 'ok', sentence: 'No agent start is waiting on Lattice Aspect’s starter.' }];
  return [{ state: 'warning', sentence: `Lattice Aspect’s starter stopped answering ${since(stuckAt, s.now())}. Agents still start, but each start can make the app pause for up to a second. This lasts until the starter answers again or the terminals, commands and agents it started have ended.` }];
}

/**
 * The build this service runs (Issues and Releases A2): what it loaded at its start, and whether dist still holds that
 * build. A dist replaced while the service kept running (an install without a restart) means this process serves an
 * older build than the one on disk, and a page loaded now gets the newer page bundle. Reads one small file; hashes nothing.
 */
function buildFindings(s: HealthSources): HealthFinding[] {
  const facts = s.build?.();
  if (!facts) return [];
  const { loaded, onDisk } = facts, now = s.now();
  const gateway = 'The MCP gateway runs from the source folder and isn’t part of this check.';
  // run from source (development, tests) there is no build to know: nothing is wrong, and that is what is said
  if (!loaded.known && loaded.reason === 'source') return [{ state: 'ok', sentence: `Lattice Aspect is running from its source folder, not from a build, so there’s no build to compare. ${gateway}` }];
  // a new install's build with no manifest (a copy's installer, npm run build) is not compared, which is no fault and needs
  // nothing (2026-11-26: a tester was told to run the owner's install command). An earlier install's unstamped build (an
  // npm run build that replaced the dist/ the owner's app serves) is still flagged with its hint (review F4).
  if (!loaded.known && (loaded.reason ?? 'missing') === 'missing' && s.newInstall?.()) return [{ state: 'ok', sentence: `This copy was built without a build record, so its exact build isn’t compared. Nothing needs doing. It started ${since(loaded.startedAt, now)}.` }];
  if (!loaded.known) {
    const words: Record<string, string> = { missing: 'its build has no build record (it wasn’t made by release.mjs install)', unreadable: 'its build record couldn’t be read', invalid: 'its build record isn’t valid', newer: 'its build record is in a newer format' };
    const why = words[loaded.reason ?? 'missing'] ?? words.missing;
    return [{ state: 'unknown', sentence: `The exact build Lattice Aspect is running isn’t known: ${why}. It started ${since(loaded.startedAt, now)}.`, fix: 'Install with node scripts/release.mjs install --restart, which records the build and checks it.' }];
  }
  const id = loaded.buildId!.slice(0, 12), commit = loaded.source?.commit ? `, commit ${loaded.source.commit.slice(0, 8)}${loaded.source.clean ? '' : ' with uncommitted changes'}` : '';
  if (onDisk && onDisk.buildId && onDisk.buildId !== loaded.buildId) return [{ state: 'warning', sentence: `Lattice Aspect is still running build ${id}, from when it started ${since(loaded.startedAt, now)}. A different build, ${onDisk.buildId.slice(0, 12)}, is now installed${onDisk.builtAt ? ` (built ${since(onDisk.builtAt, now)})` : ''}.`, fix: 'Quit Lattice Aspect and open it again to run the new build.' }];
  if (onDisk && !onDisk.buildId) return [{ state: 'warning', sentence: `Lattice Aspect is running build ${id}, but the installed build has no usable build record (${onDisk.problem ?? 'not readable'}), so it isn’t known which build that is.`, fix: 'Install again with node scripts/release.mjs install --restart, or go back to a saved copy.' }];
  return [{ state: 'ok', sentence: `Build ${id}${commit}, running since Lattice Aspect started ${since(loaded.startedAt, now)}. ${gateway}` }];
}

/** The registry, in the order the list is read when everything is fine. notify: where a key's due warning goes. */
export function healthChecks(s: HealthSources, opts: { notify?: (notices: KeyNotice[]) => void; moduleOn?: (id: ModuleId) => boolean } = {}): HealthCheck[] {
  // what the gateway check last found at the port, for the key check that runs after it
  let gatewayAnswered: boolean | undefined;
  // upgrade plan 5.2: a check of a module that is switched off is not listed (and so never runs, nor probes the gateway's
  // port), and the Runtimes check leaves out the Local rows while the Local models module is off
  const on = (id: ModuleId) => opts.moduleOn?.(id) !== false;
  const checks: Array<HealthCheck & { module?: ModuleId }> = [
    { module: 'mcp-gateway', id: 'gateway', title: 'MCP gateway', everyMs: 5 * MIN, timeoutMs: 10_000, run: () => gatewayFindings(s, (answers) => { gatewayAnswered = answers; }) },
    { module: 'mcp-gateway', id: 'gateway-reads', title: 'Gateway reads', everyMs: 5 * MIN, run: () => gatewayReadFindings(s, gatewayAnswered) },
    { module: 'mcp-gateway', id: 'gateway-keys', title: 'Gateway keys', everyMs: 5 * MIN, run: () => gatewayKeyFindings(s, gatewayAnswered, opts.notify) },
    { id: 'runtimes', title: 'AI tools', everyMs: 30 * MIN, timeoutMs: 90_000, run: async () => (await runtimeFindings(s)).filter((f) => on('local-models') || !String(f.part ?? '').startsWith('local-')) },
    { id: 'starter', title: 'Agent starter', everyMs: 5 * MIN, run: () => starterFindings(s) },
    { id: 'usage', title: 'Usage figures', everyMs: 5 * MIN, run: () => usageFindings(s) },
    { module: 'news', id: 'news', title: 'News sources', everyMs: 5 * MIN, run: () => newsFindings(s) },
    { id: 'vault', title: 'Notes folder', everyMs: 5 * MIN, run: () => vaultFindings(s) },
    { id: 'data-folder', title: 'Data folder', everyMs: 5 * MIN, run: () => dataFolderFindings(s) },
    { id: 'disk', title: 'Data drive', everyMs: 15 * MIN, run: () => diskFindings(s) },
    { id: 'pause', title: 'Pause', everyMs: 5 * MIN, run: () => pauseFindings(s) },
    { id: 'leases', title: 'Heavy jobs', everyMs: 5 * MIN, run: () => leaseFindings(s) },
    { id: 'update-marker', title: 'Unfinished update', everyMs: 5 * MIN, run: () => markerFindings(s) },
    { module: 'remote', id: 'remote-door', title: 'Remote access', everyMs: 5 * MIN, run: () => doorFindings(s) },
    { id: 'claude-app-index', title: 'Claude desktop app’s index', everyMs: 30 * MIN, run: () => appIndexFindings(s) },
    { id: 'home-git', title: 'Home folder', everyMs: 30 * MIN, run: () => homeGitFindings(s) },
    { id: 'modules', title: 'Modules', everyMs: 30 * MIN, run: () => moduleFindings(s) },
    // core (A2): listed whenever the sources can say which build this process loaded
    ...(s.build ? [{ id: 'build', title: 'Build', everyMs: 30 * MIN, run: () => buildFindings(s) }] : []),
    // one row, never printed at start (review of 2026-11-11): ok on an ordinary single-user PC, a warning only beyond that
    { id: 'folder-access', title: 'Who can open the app’s folders', everyMs: 60 * MIN, timeoutMs: 45_000, run: async () => [folderAccessFinding(await s.folderAccess())] },
  ];
  return checks.filter((c) => !c.module || on(c.module)).map(({ module: _module, ...c }) => c);
}

// ---------------------------------------------------------------- the service's own sources

/** What is looked at outside the app's own folders. A service that is not the real one (a test, a fixture) gets a machine of its own. */
export interface HealthMachine {
  home: string;
  places: () => Places;
  probeGateway: (port: number) => Promise<boolean>;
  gatewayStatusFile: string;
  /** Where the gateway says whether it can read from this app (backend-state.ts). */
  gatewayBackendFile?: string;
  updateMarkerFile: string;
  antigravity?: AntigravityPaths;
  /** Who else can open these folders (lib/folder-access.ts folderAccessReport); a machine without it reports nothing. */
  folderAccess?: (dirs: ReadonlyArray<{ dir: string; what: string }>) => Promise<FolderAccessReport | undefined>;
}

export function realMachine(): HealthMachine {
  let places: Places | undefined;
  return { home: os.homedir(), places: () => (places ??= defaultPlaces()), probeGateway, gatewayStatusFile: gatewayStatusFile(), gatewayBackendFile: gatewayBackendFile(), updateMarkerFile: updateMarkerFile(), folderAccess: (dirs) => folderAccessReport(dirs) };
}

/** For a service on a test's or fixture's data folder: nothing of the real PC is looked at, and no port is tried. */
export function hermeticMachine(dataDir: string): HealthMachine {
  const home = path.join(dataDir, 'health', 'no-home'), own = path.join(home, '.agentic-os');
  const places: Places = { ...defaultPlaces({}), home, localAppData: path.join(home, 'AppData', 'Local'), appData: path.join(home, 'AppData', 'Roaming'), env: {}, registryFile: path.join(own, 'mcp', 'clients.json') };
  return { home, places: () => places, probeGateway: async () => false, gatewayStatusFile: path.join(own, 'gateway-status.json'), gatewayBackendFile: path.join(own, 'gateway-backend.json'), updateMarkerFile: path.join(own, 'updating.json'), antigravity: antigravityPaths(home) };
}

export interface HealthServices {
  config: AppConfig;
  news: Pick<NewsService, 'status'>;
  providers: Pick<ProviderRegistry, 'resolve' | 'status'>;
  agents: Pick<AgentService, 'agentDirs' | 'managed'>;
  orchestration: Pick<OrchestrationService, 'providerUsage'>;
  vault: Pick<VaultService, 'available' | 'root'>;
  /** Direct writes by Trusted agents (vault/direct-writes.ts): whether the startup comparison gave up lately. */
  directWrites?: { unlisted(): { at: string; sentence: string } | undefined };
  pause: Pick<PauseControl, 'standing'>;
  system: Pick<SystemService, 'reading'>;
  /** Absent while the Remote door module is off (upgrade plan 5.2); its check is then not listed. */
  remote?: Pick<RemoteAccess, 'enabled' | 'listener'>;
  /** The live usage readings through each tool's own sign-in: only their report (on, state, reason), never a sign-in. */
  signInUsage?: { report(): StoredSignInReport };
  /** The optional modules (upgrade plan 5.2), for which of them did not start this run. */
  modules?: { states(): Array<{ id: ModuleId; label: string }>; failure(id: ModuleId): string | undefined };
}

/**
 * The checks' facts, from the services that already hold them. Two facts nobody held are one small look each: whether
 * the data folder can be written (a file written and removed), and whether a .git folder sits in the home folder.
 */
export function contextSources(x: HealthServices, machine: HealthMachine): HealthSources {
  const { config } = x;
  const leases = leaseReporter(config.appRoot);
  // The System panel's runtimes report, with two differences. Claude's command line is only looked for, never run:
  // nothing refuses on its release, and starting it holds the event loop (docs/LIVE-ACTIVITY.md). And Cursor's version
  // is asked of the build its adapter would run (cursorLauncher: the newest complete build), not of cursor-agent.cmd. The
  // releases seen running come from the shared record (runtime-versions.ts), which the turns write.
  const claudeSelection = () => selectClaudeBinary({
    configuredBinary: config.providers.claudeBinary,
    hasExplicitProfile: Boolean(config.providers.claudeProfile),
    dataDir: config.dataDir,
    resolveExplicit: () => x.providers.resolve('claude'),
    resolveInstalled: () => x.providers.resolve('claude'),
  });
  const runtimes = runtimesReporter({
    sessions: () => x.agents.managed?.all() ?? [],
    providerVersion: async (p) => (p === 'claude' ? { available: !!x.providers.resolve('claude') } : x.providers.status(p)),
    resolve: p => x.providers.resolve(p),
    ...(config.providers.hermesBinary ? { hermesBinary: config.providers.hermesBinary } : {}),
    localServers: config.local?.endpoints?.length ?? 0,
    ...(machine.antigravity ? { paths: machine.antigravity } : {}),
    versions: (key) => runtimeVersions(config.dataDir).list(key),
    claudeSkipped: () => claudeSelection().skipped,
    claudeProblem: () => claudeSelection().problem,
  });
  // found from install folders and PATH only, as Set up agents finds them: nothing is started
  const installed = () => new Set(detectAgents(machine.places()).filter((a) => a.installed).map((a) => a.id));
  return {
    now: () => Date.now(),
    news: () => x.news.status(),
    runtimes,
    releaseInstall: config.releaseInstall,
    gatewayAnswers: () => machine.probeGateway(machine.places().gatewayPort),
    gatewayFiles: () => {
      const places = machine.places();
      // whether the private credentials folder exists (the same look Set up agents takes); the registry inside it is never opened
      let setUp = false;
      try { setUp = fs.statSync(path.dirname(places.registryFile)).isDirectory(); } catch { setUp = false; }
      const status = readGatewayStatus(machine.gatewayStatusFile);
      const backend = machine.gatewayBackendFile ? readBackendState(machine.gatewayBackendFile) : undefined;
      return { port: places.gatewayPort, setUp, ...(status ? { status, writerAlive: pidAlive(status.pid) } : {}), contracts: contractStamp(), servicePort: config.port, ...(backend ? { backend, backendWriterAlive: pidAlive(backend.pid) } : {}) };
    },
    usage: () => {
      const found = installed();
      const live: UsageFacts['live'] = {};
      for (const p of x.signInUsage?.report().providers ?? []) if (p.provider === 'claude' || p.provider === 'codex') live[p.provider] = { on: p.on, tool: p.tool, state: p.state, ...(p.reason ? { reason: p.reason } : {}), ...(p.via ? { via: p.via } : {}) };
      return { providers: x.orchestration.providerUsage().providers, installed: { claude: found.has('claude-code') || found.has('claude-desktop'), codex: found.has('codex') }, statusLineSeenAt: claudeStatusLineSetup(config.appRoot, config.dataDir).seenAt, codexAccountOn: config.providers.codexAccountUsage === true, live };
    },
    vault: () => { const unlisted = x.directWrites?.unlisted(); return { path: x.vault.root, available: x.vault.available, ...(unlisted ? { unlisted } : {}) }; },
    // the level alone: the pause's status() keeps its own account of what was in flight, which is not this list's to touch
    pause: () => x.pause.standing,
    leases,
    updateMarker: () => ({ file: machine.updateMarkerFile, marker: readUpdateMarker(machine.updateMarkerFile) }),
    writeProbe: () => {
      const dir = path.join(config.dataDir, 'health'), file = path.join(dir, `.write-probe-${process.pid}`);
      fs.mkdirSync(dir, { recursive: true });
      try { fs.writeFileSync(file, 'ok'); } finally { fs.rmSync(file, { force: true }); }
    },
    disk: () => x.system.reading().disk,
    homeGit: () => { const dir = path.join(machine.home, '.git'); try { return fs.statSync(dir).isDirectory() ? dir : undefined; } catch { return undefined; } },
    // counted only where the Claude desktop app is: without the app there are no conversations to mistake
    claudeAppIndex: () => { const problem = claudeAppIndexProblem(x.agents.agentDirs); return problem && installed().has('claude-desktop') ? problem : undefined; },
    folderAccess: () => machine.folderAccess ? machine.folderAccess([{ dir: config.dataDir, what: 'The data folder' }, { dir: config.appRoot, what: 'Lattice Aspect\'s own folder' }, ...(config.paths?.backups && fs.existsSync(config.paths.backups) ? [{ dir: config.paths.backups, what: 'The backups folder' }] : [])]) : Promise.resolve(undefined),
    modulesFailed: () => (x.modules?.states() ?? []).flatMap((m) => { const reason = x.modules!.failure(m.id); return reason ? [{ id: m.id, label: m.label, reason }] : []; }),
    starter: () => runtimeJobs.wedgedSince(),
    build: () => buildFacts(),
    newInstall: () => !isLegacyInstall(config.dataDir, fs.existsSync(path.join(config.dataDir, 'config.json'))),
    remoteDoor: () => (x.remote ? { enabled: x.remote.enabled, listening: x.remote.listener.listening, port: x.remote.listener.port, ...(x.remote.listener.error ? { error: x.remote.listener.error } : {}) } : { enabled: false, listening: false, port: config.remotePort }),
  };
}

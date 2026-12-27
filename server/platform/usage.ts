import path from 'node:path';
import type { ProviderUsage, UsageReport, UsageWindow } from '../../shared/orchestration.js';
import type { DetectedAgent } from '../../shared/agent-detect.js';
import { CREW, NO_USAGE_SOURCE, allowanceWindow, type ClaudeStatusLineSetup, type ConnectedAgentUsage, type ConnectedUsageReport, type CrewMember, type CrewUsage, type CrewUsageReport, type CrewUsageWindow, type UsageSource, type UsageWindowKind } from '../../shared/platform.js';
import { isExternalAgent } from '../../shared/teams.js';
import { STALE_MS, claudeStatusLineFile, readClaudeStatusLine } from '../orchestration/usage.js';

/**
 * Usage by crew member (the owner, 2026-10-24). Each
 * member's allowance is the one its provider reports to this PC (orchestration/usage.ts: Codex's rollouts and daemon,
 * Claude's rate_limit_event and transcript quota records), shown as reported with its source and time. What is left is
 * 100 minus the provider's own percentage, never a count of tokens or turns. A member whose provider reports nothing here
 * is 'unknown' with the reason, and a reading whose reset time has passed says so instead of showing an old number as now.
 */

const ORDER: Record<UsageWindowKind, number> = { weekly: 0, 'five-hour': 1, other: 2 };

function kindOf(w: UsageWindow): UsageWindowKind {
  if (w.kind) return w.kind;
  if (w.windowMinutes === 10080 || /\bweekly\b/i.test(w.name)) return 'weekly';
  if (w.windowMinutes === 300 || /\b5-hour\b/i.test(w.name)) return 'five-hour';
  return 'other';
}

export function crewWindow(w: UsageWindow, observedAt: string | undefined, now: number): CrewUsageWindow {
  const reset = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
  const resetSinceReading = Number.isFinite(reset) && reset <= now;
  const used = typeof w.usedPercent === 'number' && Number.isFinite(w.usedPercent) ? Math.max(0, w.usedPercent) : undefined;
  const at = w.observedAt ?? observedAt;
  return {
    kind: kindOf(w),
    label: w.name,
    ...(used !== undefined ? { usedPercent: used } : {}),
    // after the reported reset the window started over: what is left now is not known, so no number is offered
    ...(used !== undefined && !resetSinceReading ? { remainingPercent: Math.round(Math.max(0, Math.min(100, 100 - used)) * 10) / 10 } : {}),
    ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
    resetSinceReading,
    ...(w.status ? { status: w.status } : {}),
    ...(at ? { observedAt: at } : {}),
    ...(w.source ? { source: w.source } : {}),
    // its length, only when the provider reported one: a window of unknown length never stands in for a weekly one
    ...(typeof w.windowMinutes === 'number' && Number.isFinite(w.windowMinutes) && w.windowMinutes > 0 ? { windowMinutes: w.windowMinutes } : {}),
    ...(w.overage ? { overage: true } : {}),
  };
}

type Reading = Omit<CrewUsage, 'id' | 'callsign' | 'name' | 'platform'>;

/**
 * Providers read only through a live reading the owner switches on (platform/signin/, usage.storedSignIn): with it off
 * they report nothing to this PC, and the row says so and where to turn it on (2026-11-12). With it on, their reading
 * stands, or why there is none (not signed in, no subscription, a failed ask) in its own words.
 */
const LIVE_ONLY: Partial<Record<UsageSource, string>> = {
  grok: 'Grok’s usage (the Grok CLI and Grok Bot share one allowance) is read only through the sign-in the Grok CLI keeps on this PC, and that reading is off. It can be turned on in Settings.',
  // agy shows its quota only in its CLI's interactive /usage panel (checked 2026-10-31 against agy 1.4.7 and
  // https://www.antigravity.google/docs/cli/commands/usage), so the sign-in agy keeps is the way it is read
  antigravity: 'Antigravity reports no quota to this PC by itself (agy shows it only in its interactive /usage panel): its pools are read only through the sign-in agy keeps in Windows Credential Manager, and that reading is off. It can be turned on in Settings.',
};

function readingOf(m: Pick<CrewMember, 'platform' | 'usageSource' | 'usageUnknownReason'>, providers: ProviderUsage[], now: number): Reading {
  const off = LIVE_ONLY[m.usageSource] !== undefined && !providers.some((x) => x.provider === m.usageSource) ? LIVE_ONLY[m.usageSource] : undefined;
  // a reading that is switched off says that, in the row's own line too: "reports no usage" would be untrue of a tool
  // whose usage is read the moment the switch is on (the owner, 2026-11-12)
  if (off) return { state: 'unknown', source: NO_USAGE_SOURCE, windows: [], notes: [off], brief: 'off · turn on in Settings' };
  if (m.usageSource === 'none') return { state: 'unknown', source: NO_USAGE_SOURCE, windows: [], notes: m.usageUnknownReason ? [m.usageUnknownReason] : [] };
  const p = providers.find((x) => x.provider === m.usageSource);
  if (!p || p.state === 'unavailable') return { state: 'unknown', source: p?.source ?? 'No report from the provider', ...(p?.scope ? { scope: p.scope } : {}), windows: [], notes: p?.notes ?? [], ...(p?.brief ? { brief: p.brief } : {}) };
  const windows = p.windows.map((w) => crewWindow(w, p.observedAt, now)).sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
  // the general weekly window first ("weekly window"), then any per-model one
  const weekly = windows.find((w) => w.kind === 'weekly' && !/\(.+\)$/.test(w.label.replace(/ \((primary|secondary)\)$/, ''))) ?? windows.find((w) => w.kind === 'weekly');
  const notes = [...p.notes];
  // no weekly window: the window that stands in for it (allowanceWindow: a known length over a week, or the Grok CLI's
  // billing period) is named; the navigation shows its figure under that name and never as a weekly one (2026-11-10)
  const period = weekly ? undefined : allowanceWindow(windows);
  // the provider's reader may already say why (Claude's does); one sentence is enough
  if (!weekly && !notes.some((n) => /\bweekly\b/i.test(n))) notes.unshift(period ? `${m.platform} reports its ${period.label.replace(/ \((primary|secondary)\)$/i, '')} to this PC, not a weekly window.` : `${m.platform} has not reported a weekly window to this PC.`);
  return { state: p.state, source: p.source, ...(p.observedAt ? { observedAt: p.observedAt } : {}), scope: p.scope, ...(weekly ? { weekly } : {}), windows, ...(p.credits ? { credits: p.credits } : {}), notes };
}

export function crewUsage(report: Pick<UsageReport, 'checkedAt' | 'providers'>, now: number): CrewUsageReport {
  return { checkedAt: report.checkedAt, staleAfterMs: STALE_MS, crew: CREW.map((m) => ({ id: m.callsign, callsign: m.callsign, name: m.name, platform: m.platform, ...readingOf(m, report.providers, now) })) };
}


/**
 * The runtimes with a row of their own whenever they are found here; the two Claude entries share one allowance, and so
 * do the Grok CLI and Grok Bot (the owner, 2026-11-12): one row, "Grok", for both.
 */
const RUNTIMES: Record<string, { row: string; name: string; usageSource: UsageSource; reason?: string }> = {
  'claude-code': { row: 'claude', name: 'Claude', usageSource: 'claude' },
  'claude-desktop': { row: 'claude', name: 'Claude', usageSource: 'claude' },
  codex: { row: 'codex', name: 'Codex', usageSource: 'codex' },
  'grok-cli': { row: 'grok', name: 'Grok', usageSource: 'grok' },
  antigravity: { row: 'antigravity', name: 'Antigravity', usageSource: 'antigravity' },
};

/**
 * Weekly usage by connected agent. Connected means: a runtime Agentic OS runs or lists that is found on this computer, an
 * agent whose own config has the gateway's entry, and the owner's remote agents when "remoteAgents" is on. Found from the
 * same detection as Set up agents (agent-detect.ts): no process started and no sign-in file opened. Nothing connected is
 * an empty list.
 */
export function connectedUsage(report: Pick<UsageReport, 'checkedAt' | 'providers'>, detected: readonly DetectedAgent[], remoteAgents: boolean, now: number): ConnectedUsageReport {
  const rows = new Map<string, ConnectedAgentUsage>();
  for (const a of detected) {
    if (!a.installed || a.id === 'cursor') continue;
    const known = RUNTIMES[a.id];
    if (known) {
      if (!rows.has(known.row)) rows.set(known.row, { id: known.row, name: known.name, ...readingOf({ platform: known.name, usageSource: known.usageSource, usageUnknownReason: known.reason }, report.providers, now) });
    } else if (a.mcp?.configured) {
      rows.set(a.id, { id: a.id, name: a.name, ...readingOf({ platform: a.name, usageSource: 'none', usageUnknownReason: `${a.name} is connected through the MCP gateway, which carries no usage or reset times.` }, report.providers, now) });
    }
  }
  if (remoteAgents) {
    for (const m of CREW) {
      if (!isExternalAgent(m.callsign)) continue;
      // Grok Bot (Nova) draws on the Grok CLI's allowance: the one Grok row stands for both, made here when the CLI is not
      if (m.usageSource === 'grok') { if (!rows.has('grok')) rows.set('grok', { id: 'grok', name: 'Grok', ...readingOf({ ...m, platform: 'Grok' }, report.providers, now) }); continue; }
      rows.set(m.callsign, { id: m.callsign, name: `${m.platform} (${m.name})`, ...readingOf(m, report.providers, now) });
    }
  }
  return { checkedAt: report.checkedAt, staleAfterMs: STALE_MS, agents: [...rows.values()] };
}

/**
 * What the status bar and Usage and limits list. The callsigns are the owner's own, so the crew shows only with
 * "remoteAgents" on; any other install lists what is connected here under the runtimes' own names, and nothing connected
 * is an empty list. Detection is only asked for when it is needed.
 */
export function installUsage(report: Pick<UsageReport, 'checkedAt' | 'providers'>, detected: () => readonly DetectedAgent[], remoteAgents: boolean, now: number): CrewUsageReport {
  if (remoteAgents) return crewUsage(report, now);
  const { agents, ...rest } = connectedUsage(report, detected(), false, now);
  return { ...rest, crew: agents.map((a) => ({ ...a, platform: a.name })) };
}

/** Forward slashes: Claude Code runs the command through Git Bash on Windows when it is installed, which eats backslashes. */
const slashed = (p: string) => p.replace(/\\/g, '/');

/**
 * The statusLine entry for this install, as the Claude Code documentation shapes it
 * (https://code.claude.com/docs/en/statusline: "type": "command" and a shell command). Pasting it replaces any status
 * line he has, and the script prints its own short line (model, 5-hour and weekly use) in its place.
 */
export function claudeStatusLineSetup(appRoot: string, dataDir: string, now = Date.now()): ClaudeStatusLineSetup {
  const script = path.join(appRoot, 'scripts', 'claude-statusline.mjs');
  const file = claudeStatusLineFile(dataDir);
  const command = `node "${slashed(script)}" "${slashed(file)}"`;
  const seen = readClaudeStatusLine(file, now);
  return { entry: JSON.stringify({ statusLine: { type: 'command', command } }, null, 2), command, script, file, ...(seen ? { seenAt: seen.observedAt } : {}) };
}

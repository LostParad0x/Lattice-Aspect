import { CREW, PERMISSION_CLASSES, type CrewCallsign, type CrewUsage, type CrewUsageReport, type McpReadiness, type ToolCatalog, type ToolDescriptor } from '@shared/platform';

/**
 * Stand-ins shaped like the service's answers on 2026-10-24 (server/platform/usage.ts over orchestration/usage.ts:
 * Kepler's Codex weekly window 8% used, Orion's Claude with only a stale 5-hour reading, the other four unknown; a
 * reading goes stale after 6 hours). Times are built in this machine's own time zone, so the local wording the helpers
 * produce is the same wherever the tests run.
 */

const local = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime();

/** Saturday 24 October 2026, 22:06 local. */
export const NOW = local(2026, 10, 24, 22, 6);
/** Saturday 31 October 2026, 06:04:59 local: Kepler's weekly reset. */
export const KEPLER_RESET = new Date(local(2026, 10, 31, 6, 4, 59)).toISOString();
export const iso = (t: number) => new Date(t).toISOString();
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export { local };

function unknownMember(callsign: CrewCallsign): CrewUsage {
  const c = CREW.find((m) => m.callsign === callsign)!;
  return { id: callsign, callsign, name: c.name, platform: c.platform, state: 'unknown', source: 'No provider-reported source on this PC', windows: [], notes: c.usageUnknownReason ? [c.usageUnknownReason] : [] };
}

export const CLAUDE_NO_WEEKLY = 'Claude has not reported a weekly window to this PC.';
export const CLAUDE_NOTE = 'Claude has not reported its weekly window in the turns Lattice Aspect saw; Claude Code reports a limit only in the events it chooses to send.';

export function liveReport(now = NOW): CrewUsageReport {
  const keplerSeen = iso(now - 4 * MIN);
  const weekly = { kind: 'weekly' as const, label: 'weekly window (secondary)', usedPercent: 8, remainingPercent: 92, resetsAt: KEPLER_RESET, resetSinceReading: false, observedAt: keplerSeen };
  const kepler: CrewUsage = {
    id: 'kepler',
    callsign: 'kepler',
    name: 'Kepler',
    platform: 'Codex',
    state: 'observed',
    source: 'Codex rollout (token_count rate limits)',
    observedAt: keplerSeen,
    scope: 'the Codex account that ran the newest recorded turn (Codex says which windows apply)',
    weekly,
    windows: [weekly, { kind: 'five-hour', label: '5-hour window (primary)', usedPercent: 31, remainingPercent: 69, resetsAt: iso(now + 2 * HOUR + 5 * MIN), resetSinceReading: false, observedAt: keplerSeen }],
    notes: [],
  };
  const orionSeen = iso(now - 7 * HOUR);
  const orion: CrewUsage = {
    id: 'orion',
    callsign: 'orion',
    name: 'Orion',
    platform: 'Claude',
    state: 'stale',
    source: 'Claude rate_limit_event in a transcript',
    observedAt: orionSeen,
    scope: 'the Claude account those turns ran on',
    windows: [{ kind: 'five-hour', label: '5-hour window', status: 'allowed', resetsAt: iso(now - 2 * HOUR), resetSinceReading: true, observedAt: orionSeen }],
    notes: [CLAUDE_NO_WEEKLY, CLAUDE_NOTE],
  };
  return { checkedAt: iso(now - 20_000), staleAfterMs: 6 * HOUR, crew: [unknownMember('aura'), orion, unknownMember('nova'), kepler, unknownMember('odyssey')] };
}

const tool = (over: Partial<ToolDescriptor> & Pick<ToolDescriptor, 'id' | 'name' | 'category'>): ToolDescriptor => ({
  description: `${over.name}.`,
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  environment: 'service',
  providers: 'any',
  permission: 'read',
  approval: 'none',
  timeoutMs: 10_000,
  cancellable: false,
  audit: 'observation',
  availability: { state: 'available' },
  ...over,
});

export function catalog(): ToolCatalog {
  return {
    checkedAt: iso(NOW),
    permissionClasses: PERMISSION_CLASSES,
    tools: [
      tool({ id: 'git.status', name: 'Git status', category: 'git' }),
      tool({ id: 'files.list', name: 'List files', category: 'filesystem' }),
      tool({ id: 'files.write', name: 'Write a file', category: 'filesystem', permission: 'local-write', approval: 'per-call', audit: 'action', availability: { state: 'schema-only', reason: 'Described for planning; not invocable in this build' } }),
      tool({ id: 'terminal.run', name: 'Run a command', category: 'terminal', permission: 'local-exec', approval: 'blocked', audit: 'action', availability: { state: 'available' } }),
      tool({ id: 'remote.ssh', name: 'Remote command', category: 'remote', permission: 'remote-exec', approval: 'per-call', audit: 'action', availability: { state: 'unavailable', reason: 'No remote host is configured' } }),
      tool({ id: 'x.custom', name: 'Custom', category: 'custom' as never }),
    ],
  };
}

export function readiness(): McpReadiness {
  return {
    checkedAt: iso(NOW),
    gateway: { kind: 'separate-process', endpoint: 'http://127.0.0.1:4875/mcp', tools: ['get_system_status', 'list_agents'], state: 'not-probed', owner: 'server/mcp-gateway', detail: 'Started on its own; this service does not probe it.' },
    remote: { enabled: false, detail: 'Remote MCP access is not built or enabled in this build.' },
    agents: [
      { callsign: 'aura', name: 'Aura', platform: 'ChatGPT', state: 'not-connected', transport: 'Streamable HTTP with OAuth', requirements: [{ id: 'tools', label: 'Read-only tools', status: 'done', detail: 'Eight read tools' }, { id: 'oauth', label: 'OAuth', status: 'open', detail: 'Not implemented' }, { id: 'ingress', label: 'HTTPS ingress', status: 'needs-owner-approval', detail: 'Needs Robin' }] },
      { callsign: 'nova', name: 'Nova', platform: 'Grok Bot', state: 'not-connected', transport: 'Remote HTTPS with a Bot credential or OAuth', requirements: [{ id: 'handshake', label: 'Confirm the handshake', status: 'open', detail: 'Unmeasured' }] },
    ],
    notes: [],
  };
}

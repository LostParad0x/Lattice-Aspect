import { CREW, PERMISSION_CLASSES, type AgentRunState, type McpReadiness, type PermissionClass, type PlatformCapabilityState, type PlatformProviderStatus, type ReadinessStatus, type ToolApproval, type ToolCatalog, type ToolCategory, type ToolDescriptor, type ToolEnvironment } from '@shared/platform';

/**
 * Words for the Connections panel's platform sections (2026-10-24): the shared
 * tool catalog and the remote agents' readiness. Pure, so what counts as operational is decided once and tested: only
 * 'available' and 'read-only' capabilities, and only available tools that are not blocked, read as usable; everything
 * else reads as not operational, whatever the label.
 */

export const CAPABILITY_STATE: Record<PlatformCapabilityState, string> = {
  available: 'available',
  'read-only': 'read-only',
  'needs-approval': 'needs your approval',
  disabled: 'off',
  unsupported: 'unsupported',
  unavailable: 'unavailable',
  unverified: 'unverified',
};

export const RUN_STATE: Record<AgentRunState, string> = { running: 'running', idle: 'idle', finished: 'finished', failed: 'failed', cancelled: 'cancelled', expired: 'expired', unknown: 'state unknown' };

export const TOOL_CATEGORY: Record<ToolCategory, string> = { filesystem: 'Files', code: 'Code', terminal: 'Terminal', git: 'Git', remote: 'Remote machines', computer: 'Computer use', mcp: 'MCP', workflow: 'Workflow' };
const CATEGORY_ORDER: ToolCategory[] = ['filesystem', 'code', 'terminal', 'git', 'remote', 'computer', 'mcp', 'workflow'];

export const TOOL_APPROVAL: Record<ToolApproval, string> = { none: 'no extra approval', 'per-call': 'each call waits for you', blocked: 'blocked in this build' };
export const TOOL_ENVIRONMENT: Record<ToolEnvironment, string> = { service: 'Lattice Aspect service', windows: 'Windows', wsl: 'WSL', 'remote-host': 'a remote host', cloud: 'the cloud' };
export const TOOL_AVAILABILITY: Record<ToolDescriptor['availability']['state'], string> = { available: 'available', 'schema-only': 'listed, not usable yet', unavailable: 'unavailable' };

/** How consequential a permission class is, for its colour: quiet, the accent, amber, red. */
export const PERMISSION_LEVEL: Record<PermissionClass, 'low' | 'mid' | 'high' | 'top'> = { read: 'low', 'local-write': 'mid', 'local-exec': 'mid', 'remote-exec': 'high', 'provider-write': 'high', production: 'top', destructive: 'top' };

/** Only these capability states may read as usable. */
export function capabilityOperational(state: PlatformCapabilityState): boolean {
  return state === 'available' || state === 'read-only';
}

/** A tool reads as invocable only when the catalog says it is available here and this build does not block it. */
export function toolInvocable(t: Pick<ToolDescriptor, 'availability' | 'approval'>): boolean {
  return t.availability.state === 'available' && t.approval !== 'blocked';
}

export function permissionLabel(c: PermissionClass, classes: ToolCatalog['permissionClasses'] = PERMISSION_CLASSES): string {
  return classes.find((p) => p.id === c)?.label ?? c;
}

/** The tool registry's caller kinds (server/tools/registry.ts), as a reader would say them. */
const CALLER_KIND: Record<string, string> = { user: 'you', 'managed-agent': 'managed agents', 'mcp-client': 'MCP clients' };

/** "any caller", or who it may be offered to: the registry's caller kinds, anything else as given. */
export function offeredTo(providers: ToolDescriptor['providers']): string {
  if (providers === 'any') return 'any caller';
  if (!providers.length) return 'no caller';
  return providers.map((p) => CALLER_KIND[p] ?? p).join(', ');
}

/** The crew member a provider's status names ("Polaris"). The service sends a callsign only with "remoteAgents" on. */
export function callsignName(status: Pick<PlatformProviderStatus, 'callsign'>): string | undefined {
  return status.callsign ? CREW.find((c) => c.callsign === status.callsign)?.name : undefined;
}

/** The catalog by category in a fixed order; a category this build does not know comes last under its own id. */
export function groupTools(tools: readonly ToolDescriptor[]): Array<{ category: string; label: string; tools: ToolDescriptor[]; invocable: number }> {
  const by = new Map<string, ToolDescriptor[]>();
  for (const t of tools) by.set(t.category, [...(by.get(t.category) ?? []), t]);
  const known = CATEGORY_ORDER.filter((c) => by.has(c));
  const rest = [...by.keys()].filter((c) => !CATEGORY_ORDER.includes(c as ToolCategory)).sort();
  return [...known, ...rest].map((c) => {
    const list = [...by.get(c)!].sort((a, b) => a.id.localeCompare(b.id));
    return { category: c, label: TOOL_CATEGORY[c as ToolCategory] ?? c, tools: list, invocable: list.filter(toolInvocable).length };
  });
}

/** "6 tools · 2 available · 3 schema only · 1 unavailable", counted from the catalog itself. */
export function catalogCounts(tools: readonly ToolDescriptor[]): string {
  const n = (s: ToolDescriptor['availability']['state']) => tools.filter((t) => t.availability.state === s).length;
  const blocked = tools.filter((t) => t.availability.state === 'available' && t.approval === 'blocked').length;
  const parts = [`${tools.length} tool${tools.length === 1 ? '' : 's'}`, `${n('available') - blocked} available`];
  if (blocked) parts.push(`${blocked} blocked`);
  if (n('schema-only')) parts.push(`${n('schema-only')} listed, not usable yet`);
  if (n('unavailable')) parts.push(`${n('unavailable')} unavailable`);
  return parts.join(' · ');
}

const joinAnd = (list: string[]) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}` : (list[0] ?? ''));

/** "ChatGPT (Aura) and Grok Bot (Nova)", from the readiness report. Empty when it lists none, as on any install without "remoteAgents". */
export function remoteAgentNames(mcp: Pick<McpReadiness, 'agents'> | undefined): string {
  return joinAnd(mcp?.agents.map((a) => `${a.platform} (${a.name})`) ?? []);
}

/**
 * The crew members no section covers (not a managed runtime such as Claude, Codex or Nebula's Antigravity, not
 * an MCP remote agent): GPT Work. The
 * crew is the owner's own, so it is named only once the readiness report lists its remote agents.
 */
export function uncoveredCrew(mcp: Pick<McpReadiness, 'agents'> | undefined): string {
  if (!mcp?.agents.length) return '';
  const covered = new Set<string>(['orion', 'kepler', 'nebula', 'polaris', 'aura', 'nova', ...mcp.agents.map((a) => a.callsign)]);
  return CREW.filter((c) => !covered.has(c.callsign))
    .map((c) => `${c.platform} (${c.name})`)
    .join(', ');
}

const REQUIREMENT_ORDER: ReadinessStatus[] = ['needs-owner-approval', 'open', 'done'];
export const REQUIREMENT_GROUP: Record<ReadinessStatus, string> = { 'needs-owner-approval': 'Needs your approval', open: 'Open', done: 'Done' };

/** A remote agent's requirements by status, what waits on the owner first; empty groups left out. */
export function groupRequirements<T extends { status: ReadinessStatus }>(reqs: readonly T[]): Array<{ status: ReadinessStatus; label: string; items: T[] }> {
  return REQUIREMENT_ORDER.map((status) => ({ status, label: REQUIREMENT_GROUP[status], items: reqs.filter((r) => r.status === status) })).filter((g) => g.items.length);
}

/** "7 need your approval · 6 open · 5 done"; all done is still not connected in this build. */
export function requirementCounts(reqs: ReadonlyArray<{ status: ReadinessStatus }>): string {
  if (!reqs.length) return 'No requirement is listed.';
  const n = (s: ReadinessStatus) => reqs.filter((r) => r.status === s).length;
  if (n('done') === reqs.length) return `All ${reqs.length} done; still not connected in this build.`;
  const approval = n('needs-owner-approval');
  return [approval ? `${approval} need${approval === 1 ? 's' : ''} your approval` : '', n('open') ? `${n('open')} open` : '', n('done') ? `${n('done')} done` : ''].filter(Boolean).join(' · ');
}

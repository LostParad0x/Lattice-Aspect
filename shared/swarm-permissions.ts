import {
  ACCESS_LABEL,
  APPROVALS_LABEL,
  NETWORK_LABEL,
  ROLE_LABEL,
  ROLE_POLICY,
  defaultAccess,
  effectiveAccess,
  effectiveApprovals,
  effectiveNetwork,
  permissionOptions,
  runsTrusted,
  startingPermissions,
  widens,
  type AccessMode,
  type AgentDefaults,
  type Approvals,
  type NetworkMode,
  type WorkRole,
} from './access.js';
import { runtimeLabel } from './identity.js';
import { localRuntimeOf, localRuntimeOfModel } from './local-runtimes.js';
import {
  SWARM_RECIPE_LIMITS,
  SWARM_RUNTIMES,
  roleWork,
  type SwarmRole,
  type SwarmRules,
  type SwarmRuntime,
  type SwarmTeammateSource,
} from './swarm-recipes.js';
import type { ManagedConfig, SwarmPermissionScope } from './unified.js';

/**
 * Single authoritative Swarm permission resolver shared by server provisioning (`server/orchestration/v2/live-bridges.ts`),
 * server preview & start-time consent verification (`server/orchestration/v2/routes.ts`), and the Swarm UI
 * (`client/src/swarm/`). Pure and dependency-free (zero Node imports) so preview and provisioning cannot drift.
 */

export interface SwarmParticipantSpec {
  readonly key?: string;
  readonly role: SwarmRole;
  readonly label: string;
  readonly source: SwarmTeammateSource;
}

export interface SwarmExistingSessionLike {
  readonly id: string;
  readonly provider: string;
  readonly title?: string;
  readonly config?: Partial<SwarmPermissionScope>;
}

export interface SwarmParticipantPermissionPreview {
  readonly key?: string;
  readonly label: string;
  readonly swarmRole: SwarmRole;
  readonly role: WorkRole;
  readonly provider: SwarmRuntime;
  readonly kind: 'new' | 'existing';
  readonly model?: string;
  readonly agentId?: string;
  readonly access: AccessMode;
  readonly network: NetworkMode;
  readonly approvals: Approvals;
  readonly trusted: boolean;
  readonly confined: boolean;
  readonly usesWorktree: boolean;
  readonly attachedScope?: AttachedScope;
  readonly plainScope: string;
  readonly confinementProblem?: string;
  /** True when an existing agent's live config could not be matched yet; treated conservatively as unconfined. */
  readonly existingConfigPending?: boolean;
}

export interface SwarmHelpersPermissionPreview {
  readonly enabled: boolean;
  readonly maxExtra: number;
  readonly confined: boolean;
  readonly anyUnconfined: boolean;
  readonly anyTrusted: boolean;
  readonly anyNetworkOn: boolean;
  readonly plainScope: string;
}

export interface SwarmPermissionsAggregate {
  readonly allNewConfined: boolean;
  readonly allParticipantsConfined: boolean;
  readonly anyUnconfined: boolean;
  readonly anyNewUnconfined: boolean;
  readonly anyExisting: boolean;
  readonly anyTrusted: boolean;
  readonly anyNetworkOn: boolean;
  readonly anyBlocked: boolean;
  readonly consentFingerprint: string;
}

export interface SwarmPermissionsPreview {
  readonly participants: readonly SwarmParticipantPermissionPreview[];
  readonly helpers: SwarmHelpersPermissionPreview;
  readonly aggregate: SwarmPermissionsAggregate;
  readonly newAgentsChoice: 'mine' | 'copy';
  readonly defaultsSummary: {
    readonly access?: 'standard';
    readonly network?: 'on';
    readonly approvals?: 'trusted';
  };
}

export interface SwarmPermissionsPreviewInput {
  readonly coordinator: SwarmParticipantSpec;
  readonly teammates: readonly SwarmParticipantSpec[];
  readonly rules: Pick<SwarmRules, 'edit' | 'helpers' | 'maxAgents' | 'newAgents'>;
  readonly defaults?: AgentDefaults;
  /** Live managed sessions (keyed by session id or persistent agent id) for resolving attached existing agents. */
  readonly existingSessions?: readonly SwarmExistingSessionLike[] | ReadonlyMap<string, SwarmExistingSessionLike>;
  /** Explicit, one-draft choice for newly named Gemini participants only. Never a helper, recipe or account default. */
  readonly geminiStandard?: true;
  /** Runtimes whose restricted confinement is unavailable on this PC, mapped to the runtime's reason. */
  readonly restrictedUnavailable?: Partial<Record<SwarmRuntime, string>>;
  /** Runtimes ready on this PC that the Coordinator could provision helpers on; defaults to all SWARM_RUNTIMES. */
  readonly availableRuntimes?: readonly SwarmRuntime[];
}

export interface SwarmConsentParticipantSnapshot {
  readonly label: string;
  readonly provider: SwarmRuntime;
  readonly kind: 'new' | 'existing';
  readonly model?: string;
  readonly agentId?: string;
  readonly role: WorkRole;
  readonly access: AccessMode;
  readonly network: NetworkMode;
  readonly approvals: Approvals;
  readonly trusted: boolean;
  readonly confined: boolean;
  readonly attachedScope?: AttachedScope;
}

export interface SwarmConsentSnapshot {
  readonly consentFingerprint: string;
  readonly newAgentsChoice: 'mine' | 'copy';
  readonly participants: readonly SwarmConsentParticipantSnapshot[];
  readonly helpers: {
    readonly enabled: boolean;
    readonly maxExtra?: number;
    readonly confined: boolean;
    readonly anyUnconfined: boolean;
    readonly anyTrusted: boolean;
    readonly anyNetworkOn: boolean;
  };
  readonly aggregate: {
    readonly allNewConfined: boolean;
    readonly anyUnconfined: boolean;
    readonly anyTrusted: boolean;
    readonly anyNetworkOn: boolean;
  };
}

/**
 * The role a runtime takes for the role a swarm asks of it, as a team does: Gemini, Grok and Local lead from Review
 * (their runtimes offer Review and Edit, and Strata Test in Standard Local), and a runtime without a Test role tests
 * from Edit, which has every tool Test would.
 */
export function roleItTakes(provider: SwarmRuntime, access: AccessMode, asked: WorkRole): WorkRole {
  const offered: readonly WorkRole[] = provider === 'antigravity' || provider === 'grok'
    ? ['review', 'edit']
    : provider === 'local'
      ? (access === 'standard' ? ['review', 'edit', 'test'] : ['review', 'edit'])
      : ['review', 'edit', 'test', 'coordinate'];
  if (offered.includes(asked)) return asked;
  return asked === 'coordinate' ? 'review' : 'edit';
}

export type ResolveSwarmAgentConfigResult =
  | { readonly ok: true; readonly config: ManagedConfig }
  | { readonly ok: false; readonly reason: string };

/**
 * Resolves the exact `ManagedConfig` that provisioning creates for a new swarm agent.
 * `server/orchestration/v2/live-bridges.ts` (`scopedAgentConfig`) delegates directly here so preview and provisioning
 * share one code path.
 */
export function resolveSwarmAgentConfig(
  provider: SwarmRuntime,
  model: string,
  asked: WorkRole,
  req: { readonly access?: AccessMode; readonly network?: NetworkMode },
  defaults: AgentDefaults | undefined,
  opts?: { readonly restrictedUnavailableReason?: string },
): ResolveSwarmAgentConfigResult {
  const hermes = provider === 'local' && localRuntimeOfModel(model) === 'hermes';
  if (hermes && req.access === 'restricted') return { ok: false, reason: 'Hermes requires Standard Local. Choose a Strata model to stay in a restricted copy.' };
  const start0 = { access: hermes ? 'standard' as const : defaultAccess(provider), network: hermes ? 'on' as const : 'off' as const, policy: ROLE_POLICY[asked] };
  const access: AccessMode = req.access ?? startingPermissions(provider, start0, defaults).access;
  const role = roleItTakes(provider, access, asked);
  const policy = ROLE_POLICY[role];
  const perms = startingPermissions(provider, { ...start0, policy }, defaults, hermes ? { localRuntime: 'hermes', network: 'on' } : req.access ? { access: req.access } : {});
  if (access === 'restricted') {
    if (effectiveAccess(provider, { access: 'restricted' }) !== 'restricted') {
      return {
        ok: false,
        reason: `${runtimeLabel(provider)} can’t be kept to its own copy on this PC, so it can’t join a swarm whose new agents keep to their copies. Pick another AI tool, or let new agents work as your other agents do.`,
      };
    }
    if (opts?.restrictedUnavailableReason) {
      return {
        ok: false,
        reason: opts.restrictedUnavailableReason,
      };
    }
  }
  // An explicit Restricted request is the Swarm copy rule. An inherited Restricted default
  // in the ordinary creation mode can still use the owner's network preference.
  const copy = req.access === 'restricted';
  const wanted = copy ? 'off' : req.network ?? (access === perms.access ? perms.network : 'off');
  // Where this mode cannot hold the network off (Claude's and Codex's Standard Local run unconfined commands), the honest
  // setting is the one it can enforce: On, which is what such an agent has anyway.
  const choices = permissionOptions(provider, access, undefined, provider === 'local' ? localRuntimeOfModel(model) ?? 'strata' : undefined).network;
  if (copy && !choices.some((c) => c.value === 'off' && c.available)) {
    return { ok: false, reason: runtimeLabel(provider) + ' can’t keep a copy offline. Choose another AI tool.' };
  }
  const network: NetworkMode = choices.some((c) => c.value === wanted && c.available)
    ? wanted
    : choices.find((c) => c.value === 'on' && c.available)
      ? 'on'
      : (choices.find((c) => c.available)?.value ?? wanted);
  return {
    ok: true,
    config: {
      model,
      ...(hermes ? { localRuntime: 'hermes' as const } : {}),
      role,
      policy,
      access,
      ...(network !== 'off' || access === 'restricted' ? { network } : {}),
      ...(access === perms.access && perms.approvals === 'trusted' ? { approvals: 'trusted' as const } : {}),
      trustRuntime: true,
    },
  };
}

/** Deterministic 128-bit hex fingerprint (pure JS, zero Node/WebCrypto dependency) for consent snapshot parity. */
function stableFingerprint(payload: string): string {
  // Two independent 64-bit FNV-1a lanes over UTF-16 code units -> 32 lowercase hex chars
  const FNV_PRIME = 0x100000001b3n;
  const MASK64 = 0xffffffffffffffffn;
  let h1 = 0xcbf29ce484222325n;
  let h2 = 0x84222325cbf29ce4n;
  for (let i = 0; i < payload.length; i++) {
    const ch = BigInt(payload.charCodeAt(i));
    h1 = ((h1 ^ ch) * FNV_PRIME) & MASK64;
    h2 = ((h2 ^ (ch + BigInt((i + 1) * 31))) * FNV_PRIME) & MASK64;
  }
  return `${h1.toString(16).padStart(16, '0')}${h2.toString(16).padStart(16, '0')}`;
}

function lookupExistingSession(
  agentId: string,
  sessions: SwarmPermissionsPreviewInput['existingSessions'],
): SwarmExistingSessionLike | undefined {
  if (!sessions) return undefined;
  if (sessions instanceof Map) {
    const direct = sessions.get(agentId);
    if (direct) return direct;
    const bare = agentId.startsWith('agent_managed_') ? agentId.slice('agent_managed_'.length) : undefined;
    return bare ? sessions.get(bare) : undefined;
  }
  const bare = agentId.startsWith('agent_managed_') ? agentId.slice('agent_managed_'.length) : undefined;
  return (sessions as readonly SwarmExistingSessionLike[]).find(
    (s) => s.id === agentId || `agent_managed_${s.id}` === agentId || (bare !== undefined && s.id === bare),
  );
}

function askedRoleFor(spec: SwarmParticipantSpec, editAllowed: boolean): WorkRole {
  if (spec.role === 'coordinator') return 'coordinate';
  return roleWork(spec.role) === 'review' || !editAllowed ? 'review' : 'edit';
}

function describeNewParticipantScope(
  role: WorkRole,
  access: AccessMode,
  network: NetworkMode,
  approvals: Approvals,
  trusted: boolean,
  confined: boolean,
  confinementProblem?: string,
): string {
  if (confinementProblem) return `Can’t be kept to its own copy: ${confinementProblem}`;
  const netWord = `Network ${NETWORK_LABEL[network]}`;
  if (confined) {
    const workWord = role === 'review' || role === 'coordinate' ? `${ROLE_LABEL[role]} (reads only)` : `${ROLE_LABEL[role]} in its own copy`;
    return `${ACCESS_LABEL[access]} (stays in its own copy) · ${workWord} · ${APPROVALS_LABEL[approvals]} · ${netWord}`;
  }
  if (trusted) {
    return `${ACCESS_LABEL[access]} (Trusted, every tool, not limited to its copy) · starts in its own copy · ${ROLE_LABEL[role]} · ${netWord}`;
  }
  return `${ACCESS_LABEL[access]} (starts in its own copy, not limited to it) · ${ROLE_LABEL[role]} · ${APPROVALS_LABEL[approvals]} · ${netWord}`;
}

type AttachedScope = Omit<SwarmPermissionScope, 'role' | 'network' | 'access' | 'approvals'>;

/** Compare identifiers without copying paths, destinations, or connection names into run metadata or previews.
 * The same tag is used for both MCP levels so widens() recognises an act-to-read downgrade. */
export function attachedScope(cfg: Partial<SwarmPermissionScope>, tag = stableFingerprint): AttachedScope {
  const names = (items: string[]) => items.map(n => n === '*' ? n : tag('mcp:' + n)).sort();
  return {
    policy: cfg.policy ?? ROLE_POLICY[cfg.role ?? 'review'],
    ...(cfg.localRuntime ? { localRuntime: cfg.localRuntime } : {}),
    ...(cfg.locations?.length ? { locations: cfg.locations.map(l => ({ path: tag('path:' + l.path.toLowerCase()), write: l.write }))
      .sort((a, b) => a.path.localeCompare(b.path)) } : {}),
    ...(cfg.domains?.length ? { domains: cfg.domains.map(d => tag('domain:' + d)).sort() } : {}),
    ...(cfg.mcp?.length ? { mcp: names(cfg.mcp) } : {}),
    ...(cfg.mcpRead?.length ? { mcpRead: names(cfg.mcpRead) } : {}),
    ...(cfg.tools?.length ? { tools: [...cfg.tools].sort() } : {}),
    ...(cfg.grants?.length ? { grants: [...cfg.grants].sort() } : {}),
  };
}

export function participantNetwork(provider: SwarmRuntime, cfg: Partial<SwarmPermissionScope>): NetworkMode {
  const choices = permissionOptions(provider, effectiveAccess(provider, cfg), undefined, provider === 'local' ? localRuntimeOf(cfg) : undefined).network;
  const requested = effectiveNetwork(cfg);
  return !choices.some(c => c.value === requested && c.available) && choices.some(c => c.value === 'on' && c.available) ? 'on' : requested;
}

export function extraScopeWords(cfg: Partial<SwarmPermissionScope>): string {
  const write = cfg.locations?.filter(l => l.write).length ?? 0;
  const read = (cfg.locations?.length ?? 0) - write;
  return [
    ...(write ? [pluralCount(write, 'extra writable folder')] : []),
    ...(read ? [pluralCount(read, 'extra read-only folder')] : []),
    ...(cfg.tools?.length ? [cfg.tools.join(', ')] : []),
    ...(cfg.domains?.length ? [pluralCount(cfg.domains.length, 'allowed destination')] : []),
    ...(cfg.mcp?.length ? [cfg.mcp.includes('*') ? 'all MCP connections (read and act)' : pluralCount(cfg.mcp.length, 'MCP connection') + ' (read and act)'] : []),
    ...(cfg.mcpRead?.length ? [pluralCount(cfg.mcpRead.length, 'read-only MCP connection')] : []),
    ...(cfg.grants?.length ? ['extra tools (' + cfg.grants.join(', ') + ')'] : []),
  ].join(' · ');
}

export function describeExistingParticipantScope(
  role: WorkRole,
  access: AccessMode,
  network: NetworkMode,
  approvals: Approvals,
  trusted: boolean,
  cfg: Partial<SwarmPermissionScope>,
): string {
  const bound = access === 'restricted' ? 'its folder and what you approved' : trusted ? 'Trusted, every tool, not limited to its folder' : 'not limited to its folder';
  const extras = extraScopeWords(cfg);
  return `keeps own folder & settings · ${ACCESS_LABEL[access]} (${bound}) · ${ROLE_LABEL[role]} · ${APPROVALS_LABEL[approvals]} · Network ${NETWORK_LABEL[network]}${extras ? ` · ${extras}` : ''}`;
}

function resolveParticipant(
  spec: SwarmParticipantSpec,
  input: SwarmPermissionsPreviewInput,
): SwarmParticipantPermissionPreview {
  const newAgentsChoice = input.rules.newAgents ?? 'mine';
  if (spec.source.kind === 'existing') {
    const session = lookupExistingSession(spec.source.agentId, input.existingSessions);
    if (!session) {
      // Conservative fallback when existing session metadata is unavailable: never claim confinement.
      const fallbackAccess: AccessMode = 'standard';
      const fallbackRole = askedRoleFor(spec, input.rules.edit);
      return {
        ...(spec.key ? { key: spec.key } : {}),
        label: spec.label,
        swarmRole: spec.role,
        role: fallbackRole,
        provider: spec.source.provider,
        kind: 'existing',
        agentId: spec.source.agentId,
        access: fallbackAccess,
        network: 'on',
        approvals: effectiveApprovals(spec.source.provider, {}),
        trusted: false,
        confined: false,
        usesWorktree: false,
        existingConfigPending: true,
        plainScope: 'Existing agent added (keeps its folder and settings). Its exact settings haven’t loaded yet, so it’s treated as unlimited.',
      };
    }
    const provider = spec.source.provider;
    const cfg = session.config ?? {};
    const access = effectiveAccess(provider, cfg);
    const network = participantNetwork(provider, cfg);
    const approvals = effectiveApprovals(provider, cfg);
    const trusted = runsTrusted(provider, cfg);
    const role: WorkRole = cfg.role ?? (cfg.policy === 'workspace' ? 'edit' : 'review');
    const confined = access === 'restricted' && !cfg.locations?.length && !cfg.mcp?.length && !cfg.mcpRead?.length
      && !cfg.grants?.length && !cfg.tools?.length;
    return {
      ...(spec.key ? { key: spec.key } : {}),
      label: spec.label,
      swarmRole: spec.role,
      role,
      provider,
      kind: 'existing',
      agentId: spec.source.agentId,
      access,
      network,
      approvals,
      trusted,
      confined,
      usesWorktree: false,
      ...(access === 'restricted' && input.restrictedUnavailable?.[provider] ? { confinementProblem: input.restrictedUnavailable[provider], confined: false } : {}),
      attachedScope: attachedScope(cfg),
      plainScope: describeExistingParticipantScope(role, access, network, approvals, trusted, cfg),
    };
  }

  const provider = spec.source.provider;
  const asked = askedRoleFor(spec, input.rules.edit);
  const geminiStandard = provider === 'antigravity' && input.geminiStandard && newAgentsChoice !== 'copy';
  const reqAccess: AccessMode | undefined = newAgentsChoice === 'copy' ? 'restricted' : geminiStandard ? 'standard' : undefined;
  const restrictedUnavailableReason = input.restrictedUnavailable?.[provider];
  const resolved = resolveSwarmAgentConfig(
    provider,
    spec.source.model ?? 'preview',
    asked,
    reqAccess ? { access: reqAccess } : {},
    // Opting into this mode never opts into Trusted or changes any other agent's starting point.
    geminiStandard ? undefined : input.defaults,
    restrictedUnavailableReason ? { restrictedUnavailableReason } : undefined,
  );

  if (!resolved.ok) {
    const fallbackAccess = effectiveAccess(provider, { access: 'restricted' });
    const role = roleItTakes(provider, fallbackAccess, asked);
    const fallbackNetwork: NetworkMode = provider === 'opencode' || provider === 'codex' ? 'on' : 'off';
    return {
      ...(spec.key ? { key: spec.key } : {}),
      label: spec.label,
      swarmRole: spec.role,
      role,
      provider,
      kind: 'new',
      ...(spec.source.model ? { model: spec.source.model } : {}),
      access: fallbackAccess,
      network: fallbackNetwork,
      approvals: effectiveApprovals(provider, {}),
      trusted: false,
      confined: false,
      usesWorktree: true,
      confinementProblem: resolved.reason,
      plainScope: describeNewParticipantScope(role, fallbackAccess, fallbackNetwork, effectiveApprovals(provider, {}), false, false, resolved.reason),
    };
  }

  const cfg = resolved.config;
  const access = effectiveAccess(provider, cfg);
  const network = effectiveNetwork(cfg);
  const approvals = effectiveApprovals(provider, cfg);
  const trusted = runsTrusted(provider, cfg);
  const confined = access === 'restricted';
  const role = cfg.role ?? asked;
  return {
    ...(spec.key ? { key: spec.key } : {}),
    label: spec.label,
    swarmRole: spec.role,
    role,
    provider,
    kind: 'new',
    ...(spec.source.model ? { model: spec.source.model } : {}),
    access,
    network,
    approvals,
    trusted,
    confined,
    usesWorktree: true,
    plainScope: describeNewParticipantScope(role, access, network, approvals, trusted, confined),
  };
}

function resolveHelpersScope(
  input: SwarmPermissionsPreviewInput,
  teamCount: number,
): SwarmHelpersPermissionPreview {
  const newAgentsChoice = input.rules.newAgents ?? 'mine';
  const maxAgents = Math.min(SWARM_RECIPE_LIMITS.agents, input.rules.helpers ? Math.max(teamCount, input.rules.maxAgents) : teamCount);
  const maxExtra = input.rules.helpers ? Math.max(0, maxAgents - teamCount) : 0;

  if (!input.rules.helpers) {
    return {
      enabled: false,
      maxExtra: 0,
      confined: true,
      anyUnconfined: false,
      anyTrusted: false,
      anyNetworkOn: false,
      plainScope: 'Helpers are off. No extra agents can be added once the team is set up.',
    };
  }

  if (maxExtra === 0) {
    return {
      enabled: true,
      maxExtra: 0,
      confined: true,
      anyUnconfined: false,
      anyTrusted: false,
      anyNetworkOn: false,
      plainScope: 'Helpers are switched on, but “Agents in total” leaves no room for extra helpers.',
    };
  }

  if (newAgentsChoice === 'copy') {
    return {
      enabled: true,
      maxExtra,
      confined: true,
      anyUnconfined: false,
      anyTrusted: false,
      anyNetworkOn: false,
      plainScope: `Up to ${maxExtra} ${maxExtra === 1 ? 'helper' : 'helpers'} may be added, each kept to its own copy (Project Restricted) with the internet off. AI tools that can’t be kept to a copy are refused.`,
    };
  }

  const candidates = (input.availableRuntimes && input.availableRuntimes.length > 0)
    ? input.availableRuntimes
    : SWARM_RUNTIMES;
  const asked: WorkRole = input.rules.edit ? 'edit' : 'review';
  let anyUnconfined = false;
  let anyTrusted = false;
  let anyNetworkOn = false;
  const unconfinedNames: string[] = [];

  for (const rt of candidates) {
    const res = resolveSwarmAgentConfig(rt, 'preview', asked, {}, input.defaults, { restrictedUnavailableReason: input.restrictedUnavailable?.[rt] });
    if (!res.ok) continue;
    const access = effectiveAccess(rt, res.config);
    const network = effectiveNetwork(res.config);
    const trusted = runsTrusted(rt, res.config);
    if (access !== 'restricted') {
      anyUnconfined = true;
      unconfinedNames.push(runtimeLabel(rt));
    }
    if (trusted) anyTrusted = true;
    if (network === 'on') anyNetworkOn = true;
  }

  const confined = !anyUnconfined;
  const countWord = `Up to ${maxExtra} ${maxExtra === 1 ? 'helper' : 'helpers'}`;
  const plainScope = confined
    ? `${countWord} may be added, each kept to its own copy (Project Restricted).`
    : anyTrusted
      ? `${countWord} may be added with your usual new-agent settings. Each starts in its own copy, but Trusted helpers (${unconfinedNames.join(', ')}) aren’t limited to it and have every tool.`
      : `${countWord} may be added with your usual new-agent settings. Each starts in its own copy, but Standard Local helpers (${unconfinedNames.join(', ')}) aren’t limited to it.`;

  return {
    enabled: true,
    maxExtra,
    confined,
    anyUnconfined,
    anyTrusted,
    anyNetworkOn,
    plainScope,
  };
}

/**
 * Resolves the effective permissions of every Swarm participant (Coordinator, each teammate, new vs attached existing)
 * plus helper scope and a conservative aggregate + deterministic `consentFingerprint`.
 */
export function resolveSwarmPermissionsPreview(input: SwarmPermissionsPreviewInput): SwarmPermissionsPreview {
  const allSpecs = [input.coordinator, ...input.teammates];
  const participants = allSpecs.map((spec) => resolveParticipant(spec, input));
  const helpers = resolveHelpersScope(input, allSpecs.length);
  const newAgentsChoice = input.rules.newAgents ?? 'mine';

  const newParticipants = participants.filter((p) => p.kind === 'new');
  const allNewConfined = newParticipants.every((p) => p.confined && !p.confinementProblem) && (!helpers.enabled || helpers.confined);
  const allParticipantsConfined = participants.every((p) => p.usesWorktree && p.confined && !p.confinementProblem) && (!helpers.enabled || helpers.confined);
  const anyNewUnconfined = newParticipants.some((p) => !p.confined) || (helpers.enabled && helpers.anyUnconfined);
  const anyUnconfined = participants.some((p) => !p.confined) || (helpers.enabled && helpers.anyUnconfined);
  const anyExisting = participants.some((p) => p.kind === 'existing');
  const anyTrusted = participants.some((p) => p.trusted) || (helpers.enabled && helpers.anyTrusted);
  const anyNetworkOn = participants.some((p) => p.network === 'on') || (helpers.enabled && helpers.anyNetworkOn);
  const anyBlocked = participants.some((p) => Boolean(p.confinementProblem));

  const canonical = JSON.stringify({
    v: 1,
    newAgentsChoice,
    participants: participants.map((p) => ({
      label: p.label,
      swarmRole: p.swarmRole,
      role: p.role,
      provider: p.provider,
      kind: p.kind,
      ...(p.model ? { model: p.model } : {}),
      agentId: p.agentId ?? null,
      access: p.access,
      network: p.network,
      approvals: p.approvals,
      trusted: p.trusted,
      confined: p.confined,
      ...(p.attachedScope ? { attachedScope: p.attachedScope } : {}),
      blocked: Boolean(p.confinementProblem),
    })),
    helpers: {
      enabled: helpers.enabled,
      maxExtra: helpers.maxExtra,
      confined: helpers.confined,
      anyUnconfined: helpers.anyUnconfined,
      anyTrusted: helpers.anyTrusted,
      anyNetworkOn: helpers.anyNetworkOn,
    },
  });
  const consentFingerprint = stableFingerprint(canonical);

  return {
    participants,
    helpers,
    aggregate: {
      allNewConfined,
      allParticipantsConfined,
      anyUnconfined,
      anyNewUnconfined,
      anyExisting,
      anyTrusted,
      anyNetworkOn,
      anyBlocked,
      consentFingerprint,
    },
    newAgentsChoice,
    defaultsSummary: {
      ...(input.defaults?.access ? { access: input.defaults.access } : {}),
      ...(input.defaults?.network ? { network: input.defaults.network } : {}),
      ...(input.defaults?.approvals ? { approvals: input.defaults.approvals } : {}),
    },
  };
}

export function toConsentSnapshot(preview: SwarmPermissionsPreview): SwarmConsentSnapshot {
  return {
    consentFingerprint: preview.aggregate.consentFingerprint,
    newAgentsChoice: preview.newAgentsChoice,
    participants: preview.participants.map((p) => ({
      label: p.label,
      provider: p.provider,
      kind: p.kind,
      ...(p.model ? { model: p.model } : {}),
      ...(p.agentId ? { agentId: p.agentId } : {}),
      role: p.role,
      access: p.access,
      network: p.network,
      approvals: p.approvals,
      trusted: p.trusted,
      confined: p.confined,
      ...(p.attachedScope ? { attachedScope: p.attachedScope } : {}),
    })),
    helpers: {
      enabled: preview.helpers.enabled,
      maxExtra: preview.helpers.maxExtra,
      confined: preview.helpers.confined,
      anyUnconfined: preview.helpers.anyUnconfined,
      anyTrusted: preview.helpers.anyTrusted,
      anyNetworkOn: preview.helpers.anyNetworkOn,
    },
    aggregate: {
      allNewConfined: preview.aggregate.allNewConfined,
      anyUnconfined: preview.aggregate.anyUnconfined,
      anyTrusted: preview.aggregate.anyTrusted,
      anyNetworkOn: preview.aggregate.anyNetworkOn,
    },
  };
}

const ACCESS_RANK: Record<AccessMode, number> = { restricted: 0, standard: 1 };
const NETWORK_RANK: Record<NetworkMode, number> = { off: 0, ask: 1, on: 2 };
const APPROVAL_RANK: Record<Approvals, number> = { ask: 0, scoped: 1, trusted: 2 };

export interface ScopeBroadeningCheck {
  readonly broadened: boolean;
  readonly reasons: readonly string[];
}

/**
 * Checks whether the live start-time resolved permissions broadened relative to what the user reviewed on Ground rules.
 * Any widening (`restricted -> standard`, network rank increase, approvals rank increase, `confined -> unconfined`,
 * `not trusted -> trusted`, or fingerprint mismatch when no structured snapshot is supplied) returns `broadened: true`.
 */
export function detectScopeBroadening(
  expected: { readonly expectedConsentFingerprint?: string; readonly expectedPreview?: SwarmConsentSnapshot },
  actual: SwarmPermissionsPreview,
): ScopeBroadeningCheck {
  const reasons: string[] = [];
  const snap = expected.expectedPreview;

  if (!snap) {
    if (expected.expectedConsentFingerprint && expected.expectedConsentFingerprint !== actual.aggregate.consentFingerprint) {
      reasons.push('The effective permissions changed since you reviewed Ground rules.');
    }
    return { broadened: reasons.length > 0, reasons };
  }

  if (snap.participants.length !== actual.participants.length) {
    reasons.push('The size of the reviewed team changed.');
  }
  if (snap.newAgentsChoice === 'copy' && actual.newAgentsChoice !== 'copy') {
    reasons.push('New agents are no longer required to stay in their own copies.');
  }
  for (let i = 0; i < actual.participants.length; i++) {
    const live = actual.participants[i]!;
    // Order is the provisioning order. Two teammates can legitimately share a display label.
    const prev = snap.participants[i];
    if (!prev) continue;
    if (live.model !== prev.model) reasons.push(`The model for ${live.label} changed.`);
    const nowReadOnly = live.kind === 'existing' && live.attachedScope?.policy === 'review'
      && live.role === 'review' && (prev.role === 'edit' || prev.role === 'test');
    if (live.kind !== prev.kind || live.provider !== prev.provider || live.agentId !== prev.agentId || (live.role !== prev.role && !nowReadOnly)) {
      reasons.push(`The identity, runtime or role of ${live.label} changed.`);
    }
    if (live.kind === 'existing' && live.attachedScope) {
      const prior = prev.attachedScope ?? { policy: ROLE_POLICY[prev.role] };
      const next = live.attachedScope;
      if ((prior.localRuntime ?? 'strata') !== (next.localRuntime ?? 'strata')
        || (prior.policy !== 'workspace' && next.policy === 'workspace')
        || widens(live.provider, { ...prior, ...prev }, { ...next, ...live }).length) {
        reasons.push(`${live.label} has more permissions or a different AI tool. Check the added agent’s settings.`);
      }
    }
    if (ACCESS_RANK[live.access] > ACCESS_RANK[prev.access]) {
      reasons.push(`${live.label} (${runtimeLabel(live.provider)}) broadened from ${ACCESS_LABEL[prev.access]} to ${ACCESS_LABEL[live.access]}.`);
    }
    if (prev.confined && !live.confined) {
      const msg = `${live.label} (${runtimeLabel(live.provider)}) is no longer confined to its copy.`;
      if (!reasons.some((r) => r.startsWith(`${live.label} (`))) reasons.push(msg);
    }
    if (NETWORK_RANK[live.network] > NETWORK_RANK[prev.network]) {
      reasons.push(`${live.label} (${runtimeLabel(live.provider)}) network broadened from ${NETWORK_LABEL[prev.network]} to ${NETWORK_LABEL[live.network]}.`);
    }
    if (APPROVAL_RANK[live.approvals] > APPROVAL_RANK[prev.approvals]) {
      reasons.push(`${live.label} (${runtimeLabel(live.provider)}) approvals broadened from ${APPROVALS_LABEL[prev.approvals]} to ${APPROVALS_LABEL[live.approvals]}.`);
    }
    if (!prev.trusted && live.trusted && !reasons.some((r) => r.includes(`${live.label}`) && r.includes('Trusted'))) {
      reasons.push(`${live.label} (${runtimeLabel(live.provider)}) now runs Trusted with every tool.`);
    }
  }

  if (actual.helpers.enabled) {
    if (!snap.helpers.enabled || (snap.helpers.maxExtra !== undefined && actual.helpers.maxExtra > snap.helpers.maxExtra)) {
      reasons.push('The run may add more helpers than you reviewed.');
    }
    if (snap.helpers.confined && !actual.helpers.confined) {
      reasons.push('Helpers are no longer guaranteed to be confined to their own copies.');
    }
    if (!snap.helpers.anyTrusted && actual.helpers.anyTrusted) {
      reasons.push('Helpers may now run Trusted with every tool.');
    }
    if (!snap.helpers.anyNetworkOn && actual.helpers.anyNetworkOn) {
      reasons.push('Helpers may now run with network access On.');
    }
  }

  if (snap.aggregate.allNewConfined && !actual.aggregate.allNewConfined && reasons.length === 0) {
    reasons.push('Not every new agent is kept to its own copy any more.');
  }
  if (!snap.aggregate.anyUnconfined && actual.aggregate.anyUnconfined && reasons.length === 0) {
    reasons.push('At least one agent is no longer kept to its own copy (Standard Local).');
  }
  if (!snap.aggregate.anyTrusted && actual.aggregate.anyTrusted && reasons.length === 0) {
    reasons.push('At least one agent now runs Trusted.');
  }
  if (!snap.aggregate.anyNetworkOn && actual.aggregate.anyNetworkOn && reasons.length === 0) {
    reasons.push('At least one agent now has network access On.');
  }

  return { broadened: reasons.length > 0, reasons };
}

/**
 * Truthful wording for the "Change code" rule on Ground rules, derived directly from the resolved preview.
 * NEVER claims "your files stay untouched" unless every participant and helper is genuinely confined
 * (`allNewConfined && !anyUnconfined`). Always distinguishes a Git worktree checkout from filesystem confinement.
 */
export function editRuleWordsFromPreview(preview: SwarmPermissionsPreview): string {
  const { allNewConfined, anyUnconfined, anyTrusted, anyExisting } = preview.aggregate;
  if (anyExisting) {
    const place = allNewConfined ? 'New agents stay in their own copies.' : 'Standard Local agents can work outside their own copy.';
    return `${place} Attached agents keep their folders and permissions, including any access to other locations or tools. This switch only changes new agents.`;
  }
  if (allNewConfined && !anyUnconfined) {
    return 'Each new agent works in its own copy of the project and is kept inside it (Project Restricted). Your files aren’t touched. Unticked, every new agent only reads.';
  }
  if (anyTrusted) {
    return 'Each new agent starts in its own copy of the project. At least one is Trusted with every tool, so it can change files outside its copy. Unticked, new agents are asked to review, but Trusted still gives them every tool.';
  }
  return 'Each new agent starts in its own copy of the project. Standard Local agents work as you on this PC and aren’t limited to their copy: they can read or change files outside it. Unticked, new agents are set up to review, not to change code.';
}

function pluralCount(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * Truthful plain-words summary for Ground rules, derived directly from the resolved preview.
 * NEVER claims "only in their own copies" or "your files stay untouched" unless `allNewConfined && !anyUnconfined`.
 */
export function rulesSummaryFromPreview(
  draft: {
    readonly coordinator: SwarmParticipantSpec;
    readonly teammates: readonly SwarmParticipantSpec[];
    readonly rules: SwarmRules;
  },
  projectName: string | undefined,
  preview: SwarmPermissionsPreview,
): string {
  const all = [draft.coordinator, ...draft.teammates];
  const size = all.length;
  const maxAgents = Math.min(SWARM_RECIPE_LIMITS.agents, draft.rules.helpers ? Math.max(size, draft.rules.maxAgents) : size);
  const maxParallel = Math.max(1, Math.min(draft.rules.maxParallel, maxAgents, SWARM_RECIPE_LIMITS.parallel));
  const runtimes = [...new Set(all.map((t) => runtimeLabel(t.source.provider)))];
  const who = runtimes.length > 1 ? `${runtimes.slice(0, -1).join(', ')} and ${runtimes.at(-1)}` : runtimes[0] ?? '';
  const editors = draft.teammates.some((t) => roleWork(t.role) === 'edit') && draft.rules.edit;
  const extras = draft.rules.helpers ? Math.max(0, maxAgents - size) : 0;
  const agg = preview.aggregate;

  let scopeSentence: string;
  if (agg.anyBlocked) {
    scopeSentence = 'This team cannot start with the selected access. Review the affected agents below.';
  } else if (agg.anyExisting && agg.allNewConfined) {
    scopeSentence = 'Attached agents keep their existing folders and permissions. They can use any additional locations, tools and connections you approved. Only new agents work in separate restricted copies.';
  } else if (agg.allNewConfined && !agg.anyUnconfined) {
    scopeSentence = editors
      ? 'Every agent is kept inside its own copy of the project (Project Restricted) and only changes code there. Your files aren’t touched.'
      : 'Every agent is kept inside its folder (Project Restricted) and only reads. No code is changed.';
  } else if (agg.anyTrusted) {
    scopeSentence = editors
      ? 'New agents each start in their own copy of the project, but at least one is Trusted with every tool, so nothing stops it changing files elsewhere on this PC.'
      : 'New agents are asked to review, not to change code, but at least one is Trusted with every tool, so nothing stops it changing files elsewhere on this PC.';
  } else {
    const unconfinedLabels = preview.participants.filter((p) => !p.confined && p.access === 'standard').map((p) => `${p.label} (${runtimeLabel(p.provider)})`);
    const named = unconfinedLabels.length > 0 && unconfinedLabels.length <= 3
      ? ` (${unconfinedLabels.join(', ')})`
      : '';
    scopeSentence = editors
      ? `New agents each start in their own copy of the project. Standard Local agents${named} work as you on this PC and aren’t limited to their copy.`
      : `New agents are set up to review, not to change code, though Standard Local agents${named} aren’t limited to one folder on this PC.`;
  }

  const parts = [
    `Lattice Aspect sets up ${pluralCount(all.length, 'agent')} (${who}) on ${projectName ?? 'the project'}, ${maxParallel} working at a time.`,
    scopeSentence,
    ...(agg.anyExisting && !agg.allNewConfined ? ['Attached agents keep their own folders and approved permissions.'] : []),
    ...(draft.rules.newAgents === 'copy'
      ? [agg.anyBlocked
        ? 'Some chosen AI tools can’t be kept inside their own copy on this PC. Swap them, or run them with your usual new-agent settings.'
        : 'New agents are kept to their own copy (Project Restricted), with the internet off.']
      : []),
    draft.rules.helpers
      ? (extras > 0
        ? `The Coordinator may add up to ${pluralCount(extras, 'helper')}${preview.helpers.confined ? ' (kept to their own copies)' : ' (helpers on Standard Local AI tools aren’t kept inside their copy)'}.`
        : 'There is no room for helpers at this team size.')
      : 'No helpers are added.',
    `It checks in with you after handing out ${pluralCount(draft.rules.checkInAfter, 'task')}, and pauses after ${pluralCount(draft.rules.hours, 'hour')}.`,
  ];
  return parts.join(' ');
}

/**
 * Concise single-line description for a participant card on the Team screen, aligned with its resolved preview.
 */
export function whereParticipantWorks(p: SwarmParticipantPermissionPreview): string {
  if (p.kind === 'existing') return 'Keeps its own settings and works where it already works';
  if (p.confinementProblem) return `Cannot be kept to its copy (${p.confinementProblem})`;
  if (p.confined) {
    if (p.swarmRole === 'coordinator') return 'Works in its own copy of the project (Project Restricted)';
    if (p.role === 'review') return 'Only reads and can’t change code (Project Restricted)';
    return 'Works in its own copy of the project (Project Restricted)';
  }
  if (p.trusted) {
    if (p.role === 'review' || p.role === 'coordinate') return 'Starts in its own worktree checkout, in Standard Local with every tool (Trusted)';
    return 'Starts in its own worktree checkout, in Standard Local with every tool (Trusted)';
  }
  if (p.role === 'review') return 'Starts in its own worktree checkout, set to review in Standard Local (nothing limits it)';
  return 'Starts in its own worktree checkout, in Standard Local (nothing limits it)';
}

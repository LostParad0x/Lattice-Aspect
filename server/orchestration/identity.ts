import type { AgentSendOption, AgentSummary } from '../../shared/types.js';
import type { DispatchRoute, OwnerKind, RouteCapability, SessionIdentity } from '../../shared/orchestration.js';
import { claudeModeLabel, claudeModeWrites, codexPermissionsLabel, codexSandboxWrites } from '../../shared/models.js';
import { canonical, sha256 } from './dispatch.js';

/**
 * Who a session is, who holds it and what can reach it, from the facts the Agents view already reads. Nothing here
 * launches anything. Kept apart on purpose:
 *  - createdBy (who started it) from owner (who holds its execution now);
 *  - liveness (what Agentic OS observes) from routes (what it may send, each with where the answer came from);
 *  - the fingerprint covers identity, ownership, the live process's epoch and permission state, not liveness: a session
 *    finishing a turn is normal and must not invalidate an approval, a new process or a new permission mode must.
 * Unknown stays unknown: it never reads as idle or as safe to take over (as in Orgtree's three-state liveness probe,
 * engine/backend/orgtree/liveness.py; see THIRD_PARTY_NOTICES.md).
 */

const ROUTE_OF: Record<string, DispatchRoute | undefined> = { queue: undefined, continue: 'continue', fork: undefined };

export function routeOf(provider: AgentSummary['provider'], opt: AgentSendOption): DispatchRoute | undefined {
  if (opt.mode === 'queue') return provider === 'claude' ? 'relay' : 'queue';
  return ROUTE_OF[opt.mode];
}

/** The send mode a route uses through AgentService. */
export function modeOf(route: DispatchRoute): 'queue' | 'continue' {
  return route === 'continue' ? 'continue' : 'queue';
}

function owner(a: AgentSummary, now: string): SessionIdentity['owner'] {
  const kind: OwnerKind = a.turn
    ? 'agentic-os-turn'
    : a.provider === 'claude' && a.stateSource === 'claude-cli' && (a.state === 'working' || a.state === 'idle')
      ? a.app?.current
        ? 'claude-app'
        : 'live-elsewhere'
      : a.provider === 'codex' && a.app
        ? 'codex-app'
        : a.provider === 'codex' && a.stateSource === 'transcript' && a.state === 'working'
          ? 'live-elsewhere'
          : a.state === 'ended'
            ? 'none-observed'
            : 'unknown';
  const source =
    kind === 'agentic-os-turn'
      ? `Lattice Aspect turn ${a.turn!.id}`
      : kind === 'claude-app' || kind === 'live-elsewhere'
        ? a.provider === 'claude'
          ? 'claude agents (live sessions)'
          : "the thread's rollout (a turn is open)"
        : kind === 'codex-app'
          ? "Codex's thread index (its daemon or the app may hold the thread)"
          : kind === 'none-observed'
            ? 'no live process or recent writes seen'
            : 'recent transcript writes only';
  return { kind, source, observedAt: now };
}

function createdBy(a: AgentSummary): SessionIdentity['createdBy'] {
  if (a.origin === 'agentic-os') return 'agentic-os';
  if (a.app) return a.provider === 'claude' ? 'claude-app' : 'codex-app';
  if (a.origin === 'claude-desktop') return 'claude-app';
  if (a.origin === 'codex-desktop') return 'codex-app';
  if (a.origin === 'claude-cli' || a.origin === 'claude-headless' || a.origin === 'codex-cli' || a.origin === 'antigravity-cli' || a.origin === 'grok-cli') return 'cli';
  return 'unknown';
}

/** Whose permissions a message on this route runs with, and whether that can change files. */
function permissionsFor(a: AgentSummary, route: DispatchRoute): { permissions: string; writeCapable: boolean | 'unknown' } {
  // set to Trusted in Standard Local it has every tool whatever its role (2026-11-12), so it can change files as a reviewer
  // too; the permissions words stay as they were, since they are part of the fingerprint an approved handoff is bound to
  if (a.managedPolicy) return { permissions: `Managed ${a.managedPolicy.policy} policy (revision ${a.managedPolicy.version})`, writeCapable: a.managedPolicy.policy === 'workspace' || !!a.managedPolicy.allTools };
  if (route === 'relay') return a.permissionMode ? { permissions: `the conversation's own permission mode (${claudeModeLabel(a.permissionMode)})`, writeCapable: claudeModeWrites(a.permissionMode) } : { permissions: "the conversation's own permissions (not recorded in its transcript)", writeCapable: 'unknown' };
  if (route === 'queue') {
    const label = codexPermissionsLabel(a.sandbox, a.approval);
    return { permissions: label ? `the thread's own permissions (${label})` : "the thread's own permissions (not recorded in its rollout)", writeCapable: codexSandboxWrites(a.sandbox) };
  }
  // A handoff Agentic OS runs as its own headless turn is read-only: a reviewer reads; it does not edit.
  return { permissions: "Lattice Aspect's read-only turn", writeCapable: false };
}

export function identityOf(a: AgentSummary, peerEpoch: string | undefined, now = new Date().toISOString(), providerAvailable = true): SessionIdentity {
  const routes: RouteCapability[] = [];
  for (const opt of a.send) {
    const route = routeOf(a.provider, opt);
    if (!route || routes.some((r) => r.route === route)) continue;
    const source = route === 'relay' ? "Claude Code's live-session registry (re-read just now)" : route === 'queue' ? "Codex's daemon (codex queue)" : 'the session is not open anywhere else';
    routes.push({ route, state: !providerAvailable ? 'unavailable' : opt.status === 'verified' ? 'supported' : 'unverified', source, checkedAt: now, detail: opt.detail, ...permissionsFor(a, route) });
  }
  if (!routes.length) {
    // say why nothing can reach it, rather than leaving the target silently missing
    const route: DispatchRoute = a.provider === 'claude' ? 'relay' : 'queue';
    routes.push({ route, state: providerAvailable ? 'unsupported' : 'unavailable', source: 'the session as Lattice Aspect sees it', checkedAt: now, detail: a.sendBlockedReason ?? 'Nothing Lattice Aspect can send reaches this session right now.', permissions: '—', writeCapable: 'unknown' });
  }
  const own = owner(a, now);
  const liveness: SessionIdentity['liveness'] = a.stateSource === 'file-activity' && a.state === 'active' ? 'unknown' : a.state;
  const fingerprint = sha256(
    canonical({
      key: a.key,
      createdBy: createdBy(a),
      owner: own.kind === 'agentic-os-turn' ? 'none-observed' : own.kind, // a turn Agentic OS runs is checked separately (a busy session cannot take a turn)
      app: a.app ? [a.app.sessionId, a.app.current] : undefined,
      peer: peerEpoch,
      managed: a.managedPolicy ? [a.managedId, a.managedPolicy.version, a.managedPolicy.policy, a.managedPolicy.contextHash ?? null] : undefined,
      routes: routes.map((r) => [r.route, r.state === 'unavailable' ? 'unavailable' : r.state === 'unsupported' ? 'unsupported' : 'offered', r.permissions]),
    }),
  ).slice(0, 32);
  return {
    key: a.key,
    provider: a.provider,
    sessionId: a.sessionId,
    title: a.title,
    ...(a.projectId ? { projectId: a.projectId } : {}),
    createdBy: createdBy(a),
    owner: own,
    liveness,
    ...(a.app ? { appConversationId: a.app.sessionId } : {}),
    routes,
    fingerprint,
  };
}

/** What changed between two fingerprints' inputs, in plain words, for a held record. */
export function describeChange(before: SessionIdentity | undefined, after: SessionIdentity): string {
  if (!before) return 'The target session changed since you confirmed.';
  const why: string[] = [];
  if (before.owner.kind !== after.owner.kind) why.push(`it is now held by ${after.owner.kind.replace(/-/g, ' ')} (was ${before.owner.kind.replace(/-/g, ' ')})`);
  const perms = (i: SessionIdentity) => i.routes.map((r) => `${r.route}: ${r.permissions}`).join('; ');
  if (perms(before) !== perms(after)) why.push(`its permissions or routes changed (${perms(after)})`);
  if (before.appConversationId !== after.appConversationId) why.push('its app conversation changed');
  return why.length ? `The target session changed since you confirmed: ${why.join('; ')}.` : 'The target session restarted or changed since you confirmed.';
}

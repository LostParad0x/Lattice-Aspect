import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { coded } from '../../lib/http.js';
import { writeDurable } from '../../orchestration/store.js';
import type { Backend } from '../../../shared/unified.js';
import type { GrantScope } from './contract.js';
import type { NetworkAudit, NetworkGrant, NetworkRequest, NetworkState } from '../../../shared/network.js';

/**
 * Network grants (2026-10-11, the owner’s "Agent Operations" brief): what the user allowed for an agent whose network is "Ask
 * when needed", beyond one action: for a task, for a Team Run (until it ends), or for the agent itself (until revoked).
 * Requests from agents wait here for the user. Every grant, use, refusal and revocation is audited; a revoked or ended
 * grant never covers anything again. Its own small file, so a build that does not know it simply ignores it.
 */
const LIMITS = { grants: 500, requests: 300, audit: 2000 } as const;
const now = () => new Date().toISOString();
const empty = (): NetworkState => ({ version: 1, grants: [], requests: [], audit: [] });

/** What a turn is part of: its team, its task and the Team Run that sent it (when open). */
export interface TurnScope { teamId?: string; taskId?: string; runId?: string }

export class NetworkGrants {
  private state: NetworkState;
  private readonly file: string;
  unavailable?: string;
  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'permissions', 'network.json');
    this.state = this.load();
  }
  private load(): NetworkState {
    if (!fs.existsSync(this.file)) return empty();
    try {
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (value?.version === 1 && Array.isArray(value.grants) && Array.isArray(value.requests) && Array.isArray(value.audit)) return value as NetworkState;
      this.unavailable = 'Network grants were saved by a newer or unknown version; they are left untouched and nothing is granted from them.';
    } catch { this.unavailable = 'Network grants could not be read; they are left untouched and nothing is granted from them.'; }
    return empty();
  }
  private save() { if (this.unavailable) throw coded(this.unavailable, 'UNAVAILABLE'); fs.mkdirSync(path.dirname(this.file), { recursive: true }); writeDurable(this.file, JSON.stringify(this.state)); }
  private commit<T>(work: () => T): T {
    const before = structuredClone(this.state);
    try { const out = work(); this.trim(); this.save(); return out; } catch (error) { this.state = before; throw error; }
  }
  private trim() {
    const open = (g: NetworkGrant) => !g.revokedAt;
    if (this.state.grants.length > LIMITS.grants) { const drop = this.state.grants.filter(g => !open(g)).slice(0, this.state.grants.length - LIMITS.grants); this.state.grants = this.state.grants.filter(g => !drop.includes(g)); }
    if (this.state.requests.length > LIMITS.requests) this.state.requests = [...this.state.requests.filter(r => r.state === 'pending'), ...this.state.requests.filter(r => r.state !== 'pending').slice(-(LIMITS.requests - 50))];
    if (this.state.audit.length > LIMITS.audit) this.state.audit = this.state.audit.slice(-LIMITS.audit);
  }
  private audit(entry: Omit<NetworkAudit, 'at'>) { this.state.audit.push({ at: now(), ...entry }); }

  /** The standing grant that covers a turn of this agent now, if any (agent grants always; task and run grants only for
   * a turn of that task or run). Revoked grants never cover. */
  covering(sessionId: string, scope: TurnScope): NetworkGrant | undefined {
    const live = this.state.grants.filter(g => g.sessionId === sessionId && !g.revokedAt);
    return live.find(g => g.scope === 'agent') ?? live.find(g => g.scope === 'task' && !!scope.taskId && g.taskId === scope.taskId) ?? live.find(g => g.scope === 'run' && !!scope.runId && g.runId === scope.runId);
  }
  /** Records that a grant was used (bounded: the count and the last time, and one audit line per turn or request). */
  used(grant: NetworkGrant, detail: string) {
    if (this.unavailable) return;
    try { this.commit(() => { const g = this.state.grants.find(x => x.id === grant.id); if (!g) return; g.uses++; g.lastUsedAt = now(); this.audit({ kind: 'used', grantId: g.id, sessionId: g.sessionId, scope: g.scope, detail }); }); } catch { /* the use is not lost: the turn's own record names the grant */ }
  }

  /** A grant from the user (a request card, an agent's permissions, or a decided network request). One action needs no
   * standing grant: it is only audited. A task or run grant needs that task or run. */
  grant(input: { sessionId: string; provider: Backend; scope: GrantScope; teamId?: string; taskId?: string; runId?: string; host?: string; tool?: string; reason?: string; requestId?: string }): NetworkGrant | undefined {
    if (input.scope === 'task' && !input.taskId) throw coded('A task grant needs the task the turn belongs to.', 'BAD_REQUEST');
    if (input.scope === 'run' && !input.runId) throw coded('A Team Run grant needs an open Team Run.', 'BAD_REQUEST');
    return this.commit(() => {
      if (input.scope === 'action') { this.audit({ kind: 'granted', sessionId: input.sessionId, scope: 'action', ...(input.requestId ? { requestId: input.requestId } : {}), detail: `Allowed once${input.host ? `: ${input.host}` : ''}${input.tool ? ` (${input.tool})` : ''}.` }); return undefined; }
      const prior = this.covering(input.sessionId, input);
      if (prior && (prior.scope === input.scope || prior.scope === 'agent')) return prior;
      const g: NetworkGrant = { id: `ng${randomBytes(5).toString('hex')}`, sessionId: input.sessionId, provider: input.provider, scope: input.scope, ...(input.teamId ? { teamId: input.teamId } : {}), ...(input.taskId && input.scope === 'task' ? { taskId: input.taskId } : {}), ...(input.runId && input.scope === 'run' ? { runId: input.runId } : {}), ...(input.host ? { host: input.host } : {}), ...(input.tool ? { tool: input.tool } : {}), ...(input.reason ? { reason: input.reason.slice(0, 400) } : {}), by: 'user', createdAt: now(), uses: 0 };
      this.state.grants.push(g);
      this.audit({ kind: 'granted', grantId: g.id, sessionId: g.sessionId, scope: g.scope, ...(input.requestId ? { requestId: input.requestId } : {}), detail: `Network granted for ${g.scope === 'agent' ? 'this agent until revoked' : g.scope === 'run' ? 'this Team Run' : 'this task'}${input.host ? ` (first request: ${input.host})` : ''}.` });
      return g;
    });
  }
  revoke(id: string, why = 'Revoked by you.', by: 'user' | 'system' = 'user'): NetworkGrant {
    const g = this.state.grants.find(x => x.id === id);
    if (!g) throw coded('Network grant not found.', 'NOT_FOUND');
    if (g.revokedAt) return g;
    return this.commit(() => { g.revokedAt = now(); g.revokedBy = by; this.audit({ kind: 'revoked', grantId: g.id, sessionId: g.sessionId, scope: g.scope, detail: why }); return g; });
  }
  /** A Team Run ended: its run grants end with it. */
  endRun(runId: string) {
    const live = this.state.grants.filter(g => g.runId === runId && !g.revokedAt);
    const once = this.state.requests.filter(r => r.runId === runId && r.nextTurn);
    if ((!live.length && !once.length) || this.unavailable) return;
    try { this.commit(() => { for (const r of once) delete r.nextTurn; for (const g of live) { g.revokedAt = now(); g.revokedBy = 'system'; this.audit({ kind: 'revoked', grantId: g.id, sessionId: g.sessionId, scope: 'run', detail: 'The Team Run ended; its network grant ended with it.' }); } }); } catch { /* checked again: a run grant only covers turns of an open run */ }
  }

  /** An agent asks for network (its request tool): it waits for the user. A matching pending request is reused. */
  request(input: { sessionId: string; provider: Backend; reason: string; host?: string; teamId?: string; taskId?: string; runId?: string; via: NetworkRequest['via'] }): NetworkRequest {
    const pending = this.state.requests.find(r => r.sessionId === input.sessionId && r.provider === input.provider && r.state === 'pending'
      && r.teamId === input.teamId && r.taskId === input.taskId && r.runId === input.runId);
    if (pending) return pending;
    return this.commit(() => {
      const r: NetworkRequest = { id: `nr${randomBytes(5).toString('hex')}`, sessionId: input.sessionId, provider: input.provider, reason: input.reason.slice(0, 600), ...(input.host ? { host: input.host.slice(0, 253) } : {}), ...(input.teamId ? { teamId: input.teamId } : {}), ...(input.taskId ? { taskId: input.taskId } : {}), ...(input.runId ? { runId: input.runId } : {}), via: input.via, state: 'pending', createdAt: now() };
      this.state.requests.push(r);
      this.audit({ kind: 'requested', requestId: r.id, sessionId: r.sessionId, detail: `Asked for network: ${r.reason}` });
      return r;
    });
  }
  decide(id: string, decision: { allow: false } | { allow: true; scope: GrantScope }): { request: NetworkRequest; grant?: NetworkGrant } {
    const r = this.state.requests.find(x => x.id === id);
    if (!r) throw coded('Network request not found.', 'NOT_FOUND');
    if (r.state !== 'pending') throw coded(`This request was already ${r.state}.`, 'CONFLICT');
    if (!decision.allow) return this.commit(() => { r.state = 'denied'; r.decidedAt = now(); this.audit({ kind: 'denied', requestId: r.id, sessionId: r.sessionId, detail: 'You declined the network request.' }); return { request: r }; });
    // The request tool returns immediately. Its one-use decision is for the next matching turn, unlike
    // a synchronous tool approval (grant('action')), which is already consumed by the pending tool call.
    if (decision.scope === 'action') return this.commit(() => {
      r.state = 'granted'; r.decidedAt = now(); r.scope = 'action'; r.nextTurn = true;
      this.audit({ kind: 'granted', sessionId: r.sessionId, requestId: r.id, scope: 'action', detail: 'Allowed for the next matching turn.' });
      return { request: r };
    });
    const g = this.grant({ sessionId: r.sessionId, provider: r.provider, scope: decision.scope, ...(r.teamId ? { teamId: r.teamId } : {}), ...(r.taskId ? { taskId: r.taskId } : {}), ...(r.runId ? { runId: r.runId } : {}), ...(r.host ? { host: r.host } : {}), reason: r.reason, requestId: r.id });
    this.commit(() => { r.state = 'granted'; r.decidedAt = now(); r.scope = decision.scope; if (g) r.grantId = g.id; });
    return { request: r, ...(g ? { grant: g } : {}) };
  }

  /** Consume before the runtime starts. A failed durable write must stop the send, never leave a reusable decision. */
  takeOnce(sessionId: string, provider: Backend, scope: TurnScope): string | undefined {
    if (this.unavailable) return undefined;
    const approved = this.state.requests.filter(r => r.nextTurn === true && r.state === 'granted' && r.scope === 'action'
      && r.sessionId === sessionId && r.provider === provider && r.teamId === scope.teamId && r.taskId === scope.taskId && r.runId === scope.runId);
    if (!approved.length) return undefined;
    return this.commit(() => {
      // Multiple approvals for the same next turn do not queue up permissions for subsequent turns.
      for (const r of approved) {
        delete r.nextTurn;
        this.audit({ kind: 'used', sessionId, requestId: r.id, scope: 'action', detail: 'One turn with network access.' });
      }
      return approved[0]!.id;
    });
  }

  /** MCP servers from the user's configuration named for or removed from an agent (2026-10-13), audited beside its
   * network: names only, by the user, in effect from its next turn. */
  mcp(input: { sessionId: string; enabled: string[]; removed: string[] }) {
    if (!input.enabled.length && !input.removed.length) return;
    this.commit(() => {
      if (input.enabled.length) this.audit({ kind: 'mcp-enabled', sessionId: input.sessionId, detail: `MCP server${input.enabled.length > 1 ? 's' : ''} enabled by you: ${input.enabled.join(', ')} (from its next turn).` });
      if (input.removed.length) this.audit({ kind: 'mcp-removed', sessionId: input.sessionId, detail: `MCP server${input.removed.length > 1 ? 's' : ''} removed by you: ${input.removed.join(', ')} (from its next turn).` });
    });
  }
  /** Extra native tool groups (2026-10-30, shared/tools.ts) switched on for or off an agent, audited the same way. */
  tools(input: { sessionId: string; enabled: string[]; removed: string[] }) {
    if (!input.enabled.length && !input.removed.length) return;
    this.commit(() => {
      if (input.enabled.length) this.audit({ kind: 'tools-enabled', sessionId: input.sessionId, detail: `Tools switched on by you: ${input.enabled.join(', ')} (from its next turn).` });
      if (input.removed.length) this.audit({ kind: 'tools-removed', sessionId: input.sessionId, detail: `Tools switched off by you: ${input.removed.join(', ')} (from its next turn).` });
    });
  }

  forSession(sessionId: string) {
    return { grants: this.state.grants.filter(g => g.sessionId === sessionId).slice(-50), requests: this.state.requests.filter(r => r.sessionId === sessionId).slice(-30), audit: this.state.audit.filter(a => a.sessionId === sessionId).slice(-60) };
  }
  pending() { return this.state.requests.filter(r => r.state === 'pending'); }
  all() { return this.state; }
}

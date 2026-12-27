import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../store.js';
import { newId, nowIso } from '../lib/ids.js';
import { coded } from '../lib/http.js';
import { ownerRef } from '../lib/owner.js';
import { checkProposal, PROPOSAL_LIMITS, sanitizeProposals, type WorkspaceProposal } from '../../shared/workspace-proposals.js';

export const PROPOSALS_SCHEMA_VERSION = 1;

interface ProposalsFile {
  schemaVersion: number;
  revision: number;
  proposals: WorkspaceProposal[];
  updatedAt: string;
}

export type ProposeResult = { accepted: true; proposal: WorkspaceProposal; replayed?: true } | { accepted: false; problems: string[] };

/**
 * Agent-proposed workspace starting points (Herdr H6, 2026-11-07; shared/workspace-proposals.ts), in their own file,
 * data/workspaces/proposals.json, apart from the arrangements. At most PROPOSAL_LIMITS.proposals are kept: the next is
 * refused until the owner creates or dismisses one. Each has its own revision, so creating or dismissing a proposal that
 * changed since the page read it is refused. Every write is atomic and keeps the previous good file as proposals.json.bak;
 * a damaged file is kept aside under a new name and a newer build's file is left untouched while nothing is saved.
 * Nothing here creates a workspace, starts, sends or grants anything: proposal-routes.ts makes a workspace only on the owner’s
 * click.
 */
export class ProposalStore {
  readonly file: string;
  readonly bak: string;
  private state: ProposalsFile;
  readOnly?: string;
  recovery?: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'workspaces', 'proposals.json');
    this.bak = `${this.file}.bak`;
    this.state = this.load();
  }

  private empty(): ProposalsFile {
    return { schemaVersion: PROPOSALS_SCHEMA_VERSION, revision: 0, proposals: [], updatedAt: nowIso() };
  }

  private parse(raw: unknown): ProposalsFile {
    const r = raw as Partial<ProposalsFile> | null;
    if (!r || typeof r !== 'object') throw new Error('not an object');
    return { schemaVersion: PROPOSALS_SCHEMA_VERSION, revision: typeof r.revision === 'number' && Number.isInteger(r.revision) && r.revision >= 0 ? r.revision : 0, proposals: sanitizeProposals(r.proposals), updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : nowIso() };
  }

  private load(): ProposalsFile {
    if (!fs.existsSync(this.file)) return this.empty();
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const version = (raw as { schemaVersion?: unknown })?.schemaVersion;
      if (typeof version === 'number' && version > PROPOSALS_SCHEMA_VERSION) {
        this.readOnly = `The proposed starting points were written by a newer Lattice Aspect (schema ${version}). They are kept untouched, and changes here are not saved.`;
        return this.empty();
      }
      return this.parse(raw);
    } catch (err) {
      const keptAs = `${this.file}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      try {
        fs.renameSync(this.file, keptAs);
      } catch {
        // left where it is; it is overwritten only by the next good save
      }
      let fromBak: ProposalsFile | undefined;
      try {
        fromBak = fs.existsSync(this.bak) ? this.parse(JSON.parse(fs.readFileSync(this.bak, 'utf8'))) : undefined;
      } catch {
        fromBak = undefined;
      }
      this.recovery = `The proposed starting points could not be read (${(err as Error).message}). ${fromBak ? 'The last good copy was restored.' : 'Starting with none.'}`;
      return fromBak ?? this.empty();
    }
  }

  private save(): void {
    if (this.readOnly) throw coded(this.readOnly, 'READ_ONLY');
    this.state.revision += 1;
    this.state.updatedAt = nowIso();
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    if (fs.existsSync(this.file)) {
      try {
        fs.copyFileSync(this.file, this.bak);
      } catch {
        // the backup is best effort; the write itself is still atomic
      }
    }
    writeJsonAtomic(this.file, this.state);
  }

  list(): WorkspaceProposal[] {
    return this.state.proposals;
  }

  get(id: string): WorkspaceProposal | undefined {
    return this.state.proposals.find((p) => p.id === id);
  }

  /**
   * A proposal from `from` (the gateway's authenticated principal), checked again here whatever the gateway checked. A
   * retry with the same request id answers with the proposal it made; `replaces` revises the caller's own proposal
   * (its revision moves on). Problems come back with nothing stored.
   */
  propose(from: string, raw: unknown, opts: { requestId?: string; replaces?: string } = {}): ProposeResult {
    if (this.readOnly) return { accepted: false, problems: [this.readOnly] };
    const earlier = opts.requestId ? this.state.proposals.find((p) => p.proposedBy === from && p.requestId === opts.requestId) : undefined;
    if (earlier) return { accepted: true, proposal: earlier, replayed: true };
    const checked = checkProposal(raw);
    if (!checked.ok) return { accepted: false, problems: checked.problems };
    const reason = String((raw as { reason: string }).reason).replace(/\p{Cc}/gu, ' ').trim().slice(0, PROPOSAL_LIMITS.reason);
    const now = nowIso();
    if (opts.replaces) {
      const i = this.state.proposals.findIndex((p) => p.id === opts.replaces);
      const cur = this.state.proposals[i];
      if (!cur) return { accepted: false, problems: [`replaces: no proposal ${opts.replaces} (${ownerRef()} may have created or dismissed it).`] };
      if (cur.proposedBy !== from) return { accepted: false, problems: ['replaces: only the agent that made a proposal can revise it.'] };
      const next: WorkspaceProposal = { ...cur, revision: cur.revision + 1, reason, template: { ...checked.template, id: cur.id, createdAt: cur.template.createdAt, updatedAt: now }, ...(opts.requestId ? { requestId: opts.requestId } : {}), updatedAt: now };
      this.state.proposals[i] = next;
      this.save();
      return { accepted: true, proposal: next };
    }
    if (this.state.proposals.length >= PROPOSAL_LIMITS.proposals) return { accepted: false, problems: [`At most ${PROPOSAL_LIMITS.proposals} proposals are kept, and that many are waiting for ${ownerRef()}. Revise one of yours with replaces, or wait until some are created or dismissed.`] };
    const id = newId('wp');
    const proposal: WorkspaceProposal = { id, revision: 1, proposedBy: from, reason, template: { ...checked.template, id, createdAt: now, updatedAt: now }, ...(opts.requestId ? { requestId: opts.requestId } : {}), createdAt: now, updatedAt: now };
    this.state.proposals.unshift(proposal);
    this.save();
    return { accepted: true, proposal };
  }

  /** The proposal at `revision`, else NOT_FOUND or CONFLICT (with the current one). */
  require(id: string, revision: number): WorkspaceProposal {
    const p = this.get(id);
    if (!p) throw coded('That proposal is no longer there.', 'NOT_FOUND');
    if (p.revision !== revision) throw coded('The agent revised this proposal since it was shown. Look at it again first.', 'CONFLICT', { current: p });
    return p;
  }

  /** Removes the proposal at `revision` (dismissed, or made into a workspace). */
  remove(id: string, revision: number): void {
    this.require(id, revision);
    this.state.proposals = this.state.proposals.filter((p) => p.id !== id);
    this.save();
  }
}

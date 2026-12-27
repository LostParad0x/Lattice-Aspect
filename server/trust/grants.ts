import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { coded } from '../lib/http.js';
import { redactSecrets } from '../agents/redact.js';
import { writeDurable, type DurableWriter } from '../orchestration/store.js';
import {
  GRANT_ACTIONS, GRANT_LIMITS, TRUST_IDS, TRUST_SCHEMA_VERSION, cleanNote, grantsSchemaFor, describeGrant, grantLive, grantProblem, isOwner, narrowProblem, normalScopes, normalSubject, refOf,
  type Grant, type GrantAction, type GrantChange, type GrantInput, type GrantNarrowing, type GrantView, type Principal, type PrincipalRef, type VaultScope,
} from '../../shared/trust.js';

/**
 * The grants the owner gave (upgrade plan 1.0, 2026-11-10; shared/trust.ts, docs/TRUST-MODEL.md), in the app's own
 * state: data/trust/grants.json. Never in the vault: the vault holds knowledge, and who may read it is the app's to keep.
 *
 * Only the owner changes it. Every method that changes anything takes the principal the route established and refuses
 * any that is not the owner at the PC or on a paired device, so an agent, a teammate, an Orchestrator or an external
 * assistant cannot give, narrow or withdraw a grant even from code that runs inside the service.
 *
 * It is read for every decision as it stands in memory, with no cache in front of it, so a narrowing or a withdrawal
 * holds from the very next request. Taking access away is kept even when it cannot be saved (and says so); giving
 * access is not.
 *
 * The file has a schema version, and is written with the lowest one that can hold what is in it (grantsSchemaFor: 2
 * only with a grant for every agent), so a rollback to the build before keeps every grant that build can read. One
 * written by a newer build is left untouched: nothing is granted from it and nothing
 * is saved over it. One that cannot be read is set aside under a new name and the store starts with no grants, which is
 * the safe direction. A grant in it that is not well formed grants nothing and is dropped at the next save.
 */
interface GrantsFile { schemaVersion: number; revision: number; grants: Grant[]; updatedAt: string }

export type { GrantView };

const ref = (v: unknown): PrincipalRef | undefined => {
  const r = v as { kind?: unknown; id?: unknown } | null;
  if (!r || typeof r !== 'object') return undefined;
  if (r.kind === 'user') return { kind: 'user' };
  return r.kind === 'device' && typeof r.id === 'string' && r.id.length <= 80 ? { kind: 'device', id: r.id } : undefined;
};
const isoText = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v));

/** A stored grant as this build trusts it, or undefined: one that is not well formed grants nothing. */
function sanitizeGrant(raw: unknown): Grant | undefined {
  const g = raw as Partial<Grant> | null;
  if (!g || typeof g !== 'object' || typeof g.id !== 'string' || !TRUST_IDS.grant.test(g.id)) return undefined;
  const subject = normalSubject(g.subject), givenBy = ref(g.givenBy);
  if (!subject || !givenBy || !isoText(g.givenAt) || typeof g.network !== 'boolean') return undefined;
  // read with the rule a new grant is held to, at a time before any end it names
  if (grantProblem({ subject, scopes: g.scopes, actions: g.actions, network: g.network }, 0)) return undefined;
  if (g.expiresAt !== undefined && !isoText(g.expiresAt)) return undefined;
  if (g.withdrawnAt !== undefined && !isoText(g.withdrawnAt)) return undefined;
  const history: GrantChange[] = Array.isArray(g.history) ? g.history.filter((h) => h && isoText(h.at) && !!ref(h.by) && ['given', 'narrowed', 'withdrawn'].includes(h.change) && typeof h.detail === 'string').slice(-GRANT_LIMITS.history).map((h) => ({ at: h.at, by: ref(h.by)!, change: h.change, detail: h.detail.slice(0, 600) })) : [];
  const note = cleanNote(typeof g.note === 'string' ? g.note : undefined), withdrawnBy = ref(g.withdrawnBy);
  return {
    id: g.id, revision: Number.isInteger(g.revision) && g.revision! > 0 ? g.revision! : 1, subject, scopes: normalScopes(g.scopes as VaultScope[]), actions: GRANT_ACTIONS.filter((a) => (g.actions as GrantAction[]).includes(a)), network: g.network,
    ...(note ? { note } : {}), givenBy, givenAt: g.givenAt, ...(g.expiresAt ? { expiresAt: g.expiresAt } : {}), ...(g.withdrawnAt ? { withdrawnAt: g.withdrawnAt, ...(withdrawnBy ? { withdrawnBy } : {}) } : {}), history,
  };
}

export class GrantStore {
  readonly file: string;
  private state: GrantsFile;
  /** The file was written by a newer build: nothing is granted from it, and nothing is saved. */
  unavailable?: string;
  /** What happened to a file that could not be read. */
  recovery?: string;
  /** A change that took access away is in force but could not be saved; the next save clears it. */
  unsaved?: string;

  constructor(dataDir: string, private readonly now: () => number = Date.now, private readonly writer: DurableWriter = writeDurable) {
    this.file = path.join(dataDir, 'trust', 'grants.json');
    this.state = this.load();
  }

  private empty(): GrantsFile { return { schemaVersion: TRUST_SCHEMA_VERSION, revision: 0, grants: [], updatedAt: new Date(this.now()).toISOString() }; }

  private load(): GrantsFile {
    if (!fs.existsSync(this.file)) return this.empty();
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<GrantsFile> | null;
      if (!raw || typeof raw !== 'object' || typeof raw.schemaVersion !== 'number' || !Array.isArray(raw.grants)) throw new Error('not a grants file');
      if (raw.schemaVersion > TRUST_SCHEMA_VERSION) {
        this.unavailable = `The vault grants were saved by a newer Lattice Aspect (schema ${raw.schemaVersion}). They are left untouched; in this build nothing is granted from them and no grant can be changed.`;
        return this.empty();
      }
      const grants = raw.grants.map(sanitizeGrant).filter((g): g is Grant => !!g);
      if (grants.length !== raw.grants.length) this.recovery = `${raw.grants.length - grants.length} stored grant${raw.grants.length - grants.length === 1 ? ' was' : 's were'} not well formed and grant${raw.grants.length - grants.length === 1 ? 's' : ''} nothing.`;
      return { schemaVersion: TRUST_SCHEMA_VERSION, revision: Number.isInteger(raw.revision) && raw.revision! >= 0 ? raw.revision! : 0, grants, updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(this.now()).toISOString() };
    } catch (error) {
      const aside = `${this.file}.unreadable-${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}`;
      let kept = '';
      try { fs.renameSync(this.file, aside); kept = ` It was set aside as ${path.basename(aside)}.`; } catch { /* left where it is; the next good save replaces it */ }
      this.recovery = `The vault grants could not be read (${(error as Error).message}), so no grant is in force.${kept}`;
      return this.empty();
    }
  }

  private save(): void {
    if (this.unavailable) throw coded(this.unavailable, 'UNAVAILABLE');
    this.trim();
    this.state.revision += 1;
    this.state.updatedAt = new Date(this.now()).toISOString();
    this.state.schemaVersion = grantsSchemaFor(this.state.grants);
    this.writer(this.file, JSON.stringify(this.state));
    this.unsaved = undefined;
  }

  /** Withdrawn and expired grants are kept for the record up to a limit; the oldest of them go first. Live ones stay. */
  private trim(): void {
    const over = this.state.grants.length - GRANT_LIMITS.kept;
    if (over <= 0) return;
    const now = this.now(), drop = new Set(this.state.grants.filter((g) => !grantLive(g, now)).slice(0, over));
    this.state.grants = this.state.grants.filter((g) => !drop.has(g));
  }

  private owner(by: Principal): PrincipalRef {
    if (!isOwner(by)) throw coded('Only the owner, at the PC or on a paired device, gives, narrows or withdraws a grant. Nothing was changed.', 'FORBIDDEN');
    return refOf(by);
  }

  private find(id: string): Grant {
    const g = typeof id === 'string' ? this.state.grants.find((x) => x.id === id) : undefined;
    if (!g) throw coded('That grant is not there.', 'NOT_FOUND');
    return g;
  }

  /** The grants as they stand now, for a decision. None while the file is a newer build's. */
  all(): readonly Grant[] { return this.unavailable ? [] : this.state.grants; }

  /** Every grant kept, newest first, each with its state now and one sentence that says what it gives. */
  list(): GrantView[] {
    const now = this.now();
    return [...this.state.grants].reverse().map((g) => ({ ...structuredClone(g), state: g.withdrawnAt ? 'withdrawn' as const : grantLive(g, now) ? 'live' as const : 'expired' as const, summary: describeGrant(g) }));
  }

  get(id: string): Grant { return structuredClone(this.find(id)); }

  /** A new grant from the owner. One that says exactly what a live grant says is that grant (a retry after a lost answer). */
  give(by: Principal, input: GrantInput): Grant {
    const giver = this.owner(by), now = this.now();
    if (this.unavailable) throw coded(this.unavailable, 'UNAVAILABLE');
    const problem = grantProblem(input, now);
    if (problem) throw coded(problem, 'BAD_REQUEST');
    // the note is the owner's own words, kept short and with anything that looks like a credential taken out
    const subject = normalSubject(input.subject)!, scopes = normalScopes(input.scopes), actions = GRANT_ACTIONS.filter((a) => input.actions.includes(a)), network = input.network === true, note = cleanNote(input.note === undefined ? undefined : redactSecrets(input.note.slice(0, 2000)));
    // the end in the one spelling a kept grant has, so the same end written another way is still the same grant
    const expiresAt = input.expiresAt ? new Date(Date.parse(input.expiresAt)).toISOString() : undefined;
    const same = this.state.grants.find((g) => grantLive(g, now) && JSON.stringify([g.subject, g.scopes, g.actions, g.network, g.expiresAt ?? null]) === JSON.stringify([subject, scopes, actions, network, expiresAt ?? null]));
    if (same) return structuredClone(same);
    if (this.state.grants.filter((g) => grantLive(g, now)).length >= GRANT_LIMITS.live) throw coded(`${GRANT_LIMITS.live} grants are in force already. Withdraw one first.`, 'CONFLICT');
    const at = new Date(now).toISOString();
    const grant: Grant = { id: `tg_${randomBytes(8).toString('hex')}`, revision: 1, subject, scopes, actions, network, ...(note ? { note } : {}), givenBy: giver, givenAt: at, ...(expiresAt ? { expiresAt } : {}), history: [] };
    grant.history.push({ at, by: giver, change: 'given', detail: describeGrant(grant) });
    const before = this.state.grants;
    this.state.grants = [...before, grant];
    // giving access that could not be saved is not given
    try { this.save(); } catch (error) {
      this.state.grants = before;
      throw coded(`The grant could not be saved (${(error as Error).message}), so it was not given.`, 'UNAVAILABLE');
    }
    return structuredClone(grant);
  }

  /** Makes a live grant smaller. It holds from the next decision, saved or not. */
  narrow(by: Principal, id: string, to: GrantNarrowing): Grant {
    const who = this.owner(by), now = this.now(), grant = this.find(id);
    if (this.unavailable) throw coded(this.unavailable, 'UNAVAILABLE');
    if (!grantLive(grant, now)) throw coded(grant.withdrawnAt ? 'That grant was withdrawn.' : 'That grant has ended.', 'CONFLICT');
    const problem = narrowProblem(grant, to, now);
    if (problem) throw coded(problem, 'BAD_REQUEST');
    const scopes = normalScopes(to.scopes), actions = GRANT_ACTIONS.filter((a) => to.actions.includes(a)), expiresAt = to.expiresAt ? new Date(Date.parse(to.expiresAt)).toISOString() : grant.expiresAt;
    if (JSON.stringify([scopes, actions, to.network, expiresAt ?? null]) === JSON.stringify([grant.scopes, grant.actions, grant.network, grant.expiresAt ?? null])) return structuredClone(grant);
    grant.scopes = scopes; grant.actions = actions; grant.network = to.network;
    if (expiresAt) grant.expiresAt = expiresAt;
    grant.revision += 1;
    grant.history = [...grant.history, { at: new Date(now).toISOString(), by: who, change: 'narrowed' as const, detail: describeGrant(grant) }].slice(-GRANT_LIMITS.history);
    this.keep('It is narrowed for now, but that could not be saved: after a restart the grant would be as wide as before. Narrow it again once the data folder can be written.');
    return structuredClone(grant);
  }

  /** Ends a grant. It holds from the next decision, saved or not; withdrawing one already withdrawn changes nothing. */
  withdraw(by: Principal, id: string): Grant {
    const who = this.owner(by), grant = this.find(id);
    if (this.unavailable) throw coded(this.unavailable, 'UNAVAILABLE');
    if (grant.withdrawnAt) return structuredClone(grant);
    const at = new Date(this.now()).toISOString();
    grant.withdrawnAt = at; grant.withdrawnBy = who; grant.revision += 1;
    grant.history = [...grant.history, { at, by: who, change: 'withdrawn' as const, detail: 'Withdrawn.' }].slice(-GRANT_LIMITS.history);
    this.keep('It is withdrawn for now, but that could not be saved: after a restart the grant would be back. Withdraw it again once the data folder can be written.');
    return structuredClone(grant);
  }

  /** Saves a change that took access away. It stays in force in memory if the save fails, and the caller is told. */
  private keep(ifUnsaved: string): void {
    try { this.save(); } catch (error) {
      this.unsaved = ifUnsaved;
      throw coded(`${ifUnsaved} (${(error as Error).message})`, 'UNAVAILABLE');
    }
  }
}

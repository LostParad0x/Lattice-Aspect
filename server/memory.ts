import fs from 'node:fs';
import path from 'node:path';
import type { MemoryProposal, WritebackMode } from '../shared/types.js';
import type { Store } from './store.js';
import type { AppConfig } from './config.js';
import { type VaultService, extractSection } from './vault.js';
import { sha256Text } from './lib/hash.js';
import { coded, type ErrWithCode } from './lib/http.js';
import { newId, nowIso } from './lib/ids.js';
import { resolveUnderRoot } from './lib/paths.js';
import { NOTE_EXTS, VAULT_WHO } from './vault/types.js';
import { RUNTIME_NAME, runtimeLabel } from '../shared/identity.js';

/**
 * Memory review queue. Proposals are app-owned records. Applying a proposal:
 *  - requires status 'approved' (explicit review),
 *  - re-reads the target note immediately before writing. When the note changed since the proposal was written, it is
 *    applied onto the note as it is now only where that cannot lose anything: text added at the end, or a section that
 *    still reads exactly as it did when the proposal was written. Anything else is marked 'stale' and kept, to be
 *    re-based and reviewed again. Never a silent overwrite.
 *  - preserves frontmatter, unrelated content and line endings, bumps `updated:` only,
 *  - keeps a recoverable history copy of the previous content,
 *  - targets the scratch vault, or the vault itself (upgrade plan 2.4, 2026-11-10) through the vault service's one
 *    write, which keeps the version it replaces and refuses a note that changed under it. The vault itself is written
 *    only when its history store is there and the note lies in a folder the owner made editable (Settings, Vault
 *    editing, 2026-10-22), or when canonical writes are switched on in the configuration.
 * A proposal an agent files (vault/propose-tool.ts) carries who filed it, from the service's own record. A proposal may
 * be for a note that does not exist yet; applying it creates the note, and is refused when one has appeared since.
 * Cross-process atomicity is NOT claimed: a hash check immediately before an atomic rename is the guarantee here.
 *
 * The owner's standing choice (2026-11-10; trust/writeback.ts): with it on ('apply'), an agent's allowed proposal is
 * approved by that choice and applied at once in the same call (applyAtOnce), through the same apply and the same one
 * write, to any note of the vault (canonicalRefusal). One that cannot be applied writes nothing and waits for the owner,
 * as with the choice off. A change applied to the vault itself can be undone while the note is still what it wrote.
 */

export class MemoryService {
  /** The owner's standing choice for his agents' changes, as the trust model holds it (set in app.ts); 'ask' until then. */
  standing: () => WritebackMode = () => 'ask';

  constructor(
    private readonly store: Store,
    private readonly config: AppConfig,
    private readonly vault: VaultService,
  ) {}

  list(): MemoryProposal[] {
    return this.store.state.memoryProposals;
  }

  /**
   * Create a proposal against the current note revision (scratch copy if present, else canonical; an agent's always
   * against the vault's note, which is what it read). `baseVersion` is the hash of the note's bytes as its writer read it
   * (vault_read's `version`): a section replacement is then held to the section as it read it, from the vault's history
   * when the note changed since, so a later change is never replaced unseen. A version the history does not hold leaves
   * the section to compare as unknown: it waits if the section is there.
   */
  create(input: { targetNotePath: string; section: string | null; proposedText: string; reason: string; source: MemoryProposal['source']; by?: MemoryProposal['by']; create?: boolean; baseVersion?: string }): MemoryProposal {
    // an agent read the vault itself (vault_read) and its change is applied to the vault itself: never a scratch copy's base
    const current = input.by?.kind === 'agent' ? undefined : this.readTarget(input.targetNotePath, 'scratch');
    const base = current ?? this.readTarget(input.targetNotePath, 'canonical');
    if (input.create && base) throw Object.assign(new Error(`There is already a note at ${input.targetNotePath}: propose a change to it instead.`), { code: 'CONFLICT' });
    if (!input.create && !base) throw Object.assign(new Error(`Target note not found: ${input.targetNotePath}`), { code: 'NOT_FOUND' });
    let originalExcerpt = '', baseHash = base?.sha256 ?? '';
    if (!base) originalExcerpt = '';
    else if (input.section && input.baseVersion && !current && base.hash && base.hash !== input.baseVersion) {
      const read = this.keptText(input.targetNotePath, input.baseVersion);
      const span = read === undefined ? undefined : extractSection(read.replace(/\r\n/g, '\n'), input.section);
      originalExcerpt = span ? span.text : '';
      baseHash = read === undefined ? input.baseVersion : sha256Text(read);
    } else if (input.section) {
      // headings are found on "\n" lines: a note with Windows line endings is read the same way
      const span = extractSection(base.raw.replace(/\r\n/g, '\n'), input.section);
      originalExcerpt = span ? span.text : '';
    } else {
      const lines = base.raw.split('\n');
      originalExcerpt = lines.slice(Math.max(0, lines.length - 15)).join('\n');
    }
    const now = nowIso();
    const proposal: MemoryProposal = {
      id: newId('mp'),
      targetNotePath: input.targetNotePath,
      baseHash,
      section: input.create ? null : input.section,
      originalExcerpt,
      proposedText: input.proposedText,
      reason: input.reason,
      source: input.source,
      status: 'proposed',
      createdAt: now,
      updatedAt: now,
      ...(input.by ? { by: input.by } : {}),
      ...(input.create ? { create: true as const } : {}),
      ...(input.baseVersion && input.section && !input.create ? { baseVersion: input.baseVersion } : {}),
    };
    this.store.mutate((s) => s.memoryProposals.push(proposal));
    return proposal;
  }

  review(id: string, status: 'approved' | 'rejected' | 'proposed', note?: string): MemoryProposal {
    return this.store.mutate((s) => {
      const p = s.memoryProposals.find((x) => x.id === id);
      if (!p) throw Object.assign(new Error('Proposal not found'), { code: 'NOT_FOUND' });
      if (p.status === 'applied') throw new Error('Proposal already applied');
      if (p.status === 'undone') throw coded(UNDONE_KEPT, 'CONFLICT');
      p.status = status;
      p.statusDetail = note;
      p.updatedAt = nowIso();
      return p;
    });
  }

  /**
   * Lists a change made to a note while a Trusted agent's turn ran (the owner, 2026-11-10; vault/direct-writes.ts): not a
   * proposal, a record of what happened, applied already, in the same list as the changes applied for proposals and
   * undone through the same undo (only while the note is still what was left). versionId: the version the vault's history
   * keeps of the note as it was before; null when no copy was kept (it cannot be undone, and says why). Who changed it
   * (review of 2026-11-10): `by` holds the turns whose runtime's own reported tool calls named the note. One: it is that
   * agent's change ("directly by"). Several: they ran at once and which one cannot be told. None: no author is claimed,
   * only that it changed while the turn ran (unfinished: since a turn an earlier run of the app never saw end).
   */
  recordDirect(input: { path: string; change: 'changed' | 'created' | 'removed'; versionId: string | null; earlierHash: string | null; replacedBy: string | null; during: NonNullable<MemoryProposal['direct']>['during']; by?: NonNullable<MemoryProposal['direct']>['by']; unfinished?: boolean; noCopy?: string }): MemoryProposal {
    const together = input.during.length > 1, now = nowIso(), unfinished = input.unfinished === true;
    const name = (t: { runtime: string; title: string }) => `${t.runtime in RUNTIME_NAME ? runtimeLabel(t.runtime as keyof typeof RUNTIME_NAME) : t.runtime} · ${t.title}`.slice(0, 100);
    const by = unfinished ? [] : (input.by ?? []).filter((t) => input.during.some((d) => d.actionId === t.actionId)).slice(0, 8);
    // a Codex subagent's own file change names the note for the turn that started it (vault/direct-writes.ts): said so
    const authors = by.map((t) => `${name(t)}${t.through === 'subagent' ? ' through a subagent' : ''}`), sub = by.length > 0 && by.every((t) => t.through === 'subagent');
    const who = input.during.map(name), author = by.length === 1 ? by[0]! : undefined;
    const what = input.change === 'created' ? 'Created' : input.change === 'removed' ? 'Removed' : 'Changed';
    const others = author ? input.during.filter((t) => t.actionId !== author.actionId).map(name) : [];
    const reason = unfinished
      ? `${what} since the turn${together ? 's' : ''} of ${who.join(' and ')} that did not finish (Lattice Aspect stopped before ${together ? 'they' : 'it'} ended): who changed it cannot be told.`
      : author ? `${what} directly by ${authors[0]}${others.length ? `, while ${others.join(' and ')} also ran` : ''}.`
        : by.length ? `${what} directly while ${authors.join(' and ')} ran at once: which one changed it cannot be told.`
          : `${what} while ${who.join(' and ')} ${together ? 'ran at once' : 'ran'}: Lattice Aspect cannot tell who changed it.`;
    const how = unfinished
      ? ' Lattice Aspect compared the notes when it started again'
      : by.length ? ` ${sub ? `A subagent ${author ? 'it' : 'they'} started named this note in its own file changes (recorded in Runtime activity)` : `${author ? 'Its' : 'Their'} own tool calls in that turn named this note`}. Lattice Aspect compared the notes after the turn${together ? 's' : ''}`
        : ` Nothing the runtime${together ? 's' : ''} reported in ${together ? 'those turns' : 'that turn'} named this note, so the agent may have changed it with a command, or you or another program may have. Lattice Aspect compared the notes after the turn${together ? 's' : ''}`;
    const proposal: MemoryProposal = {
      id: newId('mp'), targetNotePath: input.path, baseHash: input.earlierHash ?? '', section: null, originalExcerpt: '', proposedText: '', reason,
      source: { origin: by.length ? 'agent' : 'inferred', name: (by.length ? authors.join(' + ') : `during ${who.join(' + ')}`).slice(0, 200) }, status: 'applied', createdAt: now, updatedAt: now,
      // who filed it: said only of the one agent whose own calls named the note
      ...(author ? { by: { kind: 'agent' as const, id: author.id, runtime: author.runtime, title: author.title.slice(0, 120), actionId: author.actionId } } : {}),
      ...(input.change === 'created' ? { create: true as const } : {}),
      appliedTo: 'canonical', appliedAt: now, appliedBy: 'direct', versionId: input.versionId,
      direct: { change: input.change, during: input.during.slice(0, 8), ...(together ? { together: true as const } : {}), by, ...(unfinished ? { unfinished: true as const } : {}), replacedBy: input.replacedBy },
      statusDetail: `${reason}${how}${input.versionId ? ' and kept the note as it was before; Undo puts it back while the note is still what was left.' : `. ${input.noCopy ?? 'No copy of the note as it was before was kept, so it cannot be undone.'}`}`,
    };
    this.store.mutate((s) => s.memoryProposals.push(proposal));
    return proposal;
  }

  /** Compute the full new note content without writing. */
  preview(id: string): { current: string; next: string; targetPath: string; stale: boolean; currentHash: string } {
    const p = this.get(id);
    // a change made directly: the note as it was (from the vault's history) against the note as it is now; stale when the
    // note is no longer what the agent left (an undo would then be refused)
    if (p.appliedBy === 'direct') {
      const kept = p.versionId && this.vault.history ? this.vault.versions(VAULT_WHO.app('memory-proposals'), p.targetNotePath).find((v) => v.id === p.versionId) : undefined;
      let earlier = '';
      try { earlier = kept ? this.vault.history!.content(kept)?.toString('utf8') ?? '' : ''; } catch { earlier = ''; }
      const now = this.readTarget(p.targetNotePath, 'canonical');
      return { current: earlier, next: now?.raw ?? '', targetPath: p.targetNotePath, stale: (now?.hash ?? null) !== (p.direct?.replacedBy ?? null), currentHash: now?.sha256 ?? '' };
    }
    const current = this.readTarget(p.targetNotePath, 'scratch') ?? this.readTarget(p.targetNotePath, 'canonical');
    // a new note: nothing is there now, or one has appeared since and the proposal no longer fits
    if (p.create) return { current: current?.raw ?? '', next: newNoteText(p), targetPath: p.targetNotePath, stale: !!current, currentHash: current?.sha256 ?? '' };
    if (!current) throw Object.assign(new Error('Target note not found'), { code: 'NOT_FOUND' });
    const next = applyProposalText(current.raw, p);
    // stale only when applying could lose something: the note changed and the change touches what this would replace
    return { current: current.raw, next, targetPath: p.targetNotePath, stale: current.sha256 !== p.baseHash && !appliesCleanly(current.raw, p), currentHash: current.sha256 };
  }

  /** `by`: the owner's own click, or his standing choice (applyAtOnce is the one caller that says so). */
  apply(id: string, target: 'scratch' | 'canonical', by: 'owner' | 'standing' = 'owner'): { proposal: MemoryProposal; writtenPath?: string; historyPath?: string; problem?: string } {
    const p = this.get(id);
    if (p.status !== 'approved') throw Object.assign(new Error(`Proposal must be approved before applying (status: ${p.status})`), { code: 'NOT_APPROVED' });
    const refusal = target === 'canonical' ? this.canonicalRefusal(p.targetNotePath) : undefined;
    if (refusal) {
      const detail = `${refusal} The proposal stays approved; nothing was written.`;
      this.store.mutate((s) => {
        const x = s.memoryProposals.find((q) => q.id === id)!;
        x.statusDetail = detail;
        x.updatedAt = nowIso();
      });
      throw Object.assign(new Error(detail), { code: 'UNSUPPORTED' });
    }
    // Re-read immediately before writing.
    const live = target === 'scratch' ? (this.readTarget(p.targetNotePath, 'scratch') ?? this.readTarget(p.targetNotePath, 'canonical')) : this.readTarget(p.targetNotePath, 'canonical');
    if (!live && !p.create) throw Object.assign(new Error('Target note not found'), { code: 'NOT_FOUND' });
    // the note changed since the proposal was written: applied onto it as it is now only where nothing can be lost
    const moved = p.create ? !!live : live!.sha256 !== p.baseHash;
    if (moved && (p.create || !appliesCleanly(live!.raw, p))) {
      const detail = p.create
        ? 'Refused: a note has appeared at this path since the proposal was written. Nothing was written; propose a change to that note instead.'
        : `Refused: the part of the note this would replace changed since the proposal was written (base ${p.baseHash.slice(0, 12)}, now ${live!.sha256.slice(0, 12)}). Re-base the proposal; nothing was written.`;
      const updated = this.store.mutate((s) => {
        const x = s.memoryProposals.find((q) => q.id === id)!;
        x.status = 'stale';
        x.statusDetail = detail;
        x.updatedAt = nowIso();
        return x;
      });
      throw Object.assign(new Error(detail), { code: 'STALE', proposal: updated });
    }
    const next = p.create ? newNoteText(p) : applyProposalText(live!.raw, p);
    const destRoot = target === 'scratch' ? this.config.memory.scratchVaultDir : this.config.vaultPath!;
    const dest = resolveUnderRoot(destRoot, p.targetNotePath);
    // History copy of the pre-change content (recoverable), for the scratch copy only: the vault's one write keeps the
    // version it replaces in the vault's history store (2026-11-10, review). A new note replaces nothing.
    const historyDir = path.join(this.config.memory.scratchVaultDir, '.history');
    const historyPath = path.join(historyDir, `${p.targetNotePath.replace(/[\\/]/g, '__')}.${Date.now()}.md`);
    const copied = !!live && target === 'scratch';
    if (copied) {
      fs.mkdirSync(historyDir, { recursive: true });
      fs.writeFileSync(historyPath, live.raw, 'utf8');
    }
    let versionId: string | null | undefined, problem: string | undefined;
    if (target === 'canonical') {
      // the canonical vault is written only through the vault service's one write (upgrade plan 2.0): the previous
      // version is kept in the app's history store and a note that changed since it was read is refused
      const who = { ...VAULT_WHO.app('memory-proposals'), proposal: p.id, ...(p.by ? { filedBy: `${p.by.kind}:${p.by.id}`, runtime: p.by.runtime } : {}), appliedBy: by === 'standing' ? 'standing-choice' : 'owner' };
      const why = `Proposal ${p.id} applied${by === 'standing' ? ' at once by the owner\'s standing choice' : ''}${p.by ? `, filed by the ${p.by.runtime} agent ${p.by.id.slice(0, 8)}` : ''}: ${p.reason}`.slice(0, 300);
      const res = this.vault.write(who, { path: p.targetNotePath, content: next, baseHash: live ? live.hash ?? live.sha256 : null, why, ...(p.create ? { makeParents: true } : {}) });
      if (!res.ok) throw Object.assign(new Error(res.message), { code: res.kind === 'conflict' ? 'STALE' : 'UNAVAILABLE' });
      versionId = res.versionId;
      problem = res.problem;
    } else {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, next, 'utf8');
      fs.renameSync(tmp, dest);
    }
    // the note is written: from here the proposal is applied, with its version id, whatever its record's save does, so
    // it is never applied a second time (mutate changes the record before it saves; the next good save keeps it)
    const mark = (x: MemoryProposal) => {
      x.status = 'applied';
      x.appliedTo = target;
      x.appliedAt = nowIso();
      x.appliedBy = by;
      x.statusDetail = `Applied${by === 'standing' ? ' at once by your standing choice' : ''} to ${target} vault at ${dest}${moved ? ', onto the note as it was by then (it had changed elsewhere since the proposal was written)' : ''}${problem ? `. ${problem}` : ''}`;
      if (versionId !== undefined) x.versionId = versionId;
      x.updatedAt = nowIso();
      return x;
    };
    let proposal: MemoryProposal;
    try {
      proposal = this.store.mutate((s) => mark(s.memoryProposals.find((q) => q.id === id)!));
    } catch (error) {
      const x = mark(this.get(id));
      const unsaved = `The note was written, but the review queue could not save that this proposal was applied (${(error as Error).message}). It is marked applied for now; the next change the queue saves keeps that.`;
      x.statusDetail = `${x.statusDetail}. ${unsaved}`;
      throw coded(unsaved, 'UNAVAILABLE', { proposal: x });
    }
    return { proposal, writtenPath: dest, ...(copied ? { historyPath } : {}), ...(problem ? { problem } : {}) };
  }

  /**
   * The owner's standing choice at work (2026-11-10): an agent's proposal, just filed and allowed, approved by that choice
   * and applied to the vault itself at once, through apply's one write. Only while the choice is 'apply', and only for a
   * proposal an agent filed that nobody has reviewed. Applied at once only where nothing can be lost: text added at the
   * end, a new note, or a section replacement that carries the version of the note the agent read (review, 2026-11-10).
   * One that cannot be applied writes nothing and waits for the owner as it would with the choice off (stale when the
   * part it replaces changed), and the reason is returned. Once the note is written it is applied, even when a later step
   * failed, and `problem` says what failed.
   */
  applyAtOnce(id: string): { applied: true; proposal: MemoryProposal; writtenPath: string; problem?: string } | { applied: false; proposal: MemoryProposal; reason: string } {
    if (this.standing() !== 'apply') throw coded('Your agents\' changes wait for your approval: the choice to apply them at once is off. Nothing was written.', 'FORBIDDEN');
    const p = this.get(id);
    if (p.status !== 'proposed' || p.by?.kind !== 'agent') throw coded('Only an agent\'s proposal that nobody has reviewed yet is applied by the standing choice. Nothing was written.', 'CONFLICT');
    // `detail`: what the owner reads, when the agent is told less (an error from the PC, with its paths)
    const wait = (reason: string, detail = reason) => {
      const set = (x: MemoryProposal) => {
        if (x.status !== 'stale') x.status = 'proposed';
        x.statusDetail = `Not applied at once, so it waits for you: ${detail}`;
        x.updatedAt = nowIso();
        return x;
      };
      let proposal: MemoryProposal;
      // it waits in memory even when the queue cannot save that now (mutate changes the record before it saves)
      try { proposal = this.store.mutate((s) => set(s.memoryProposals.find((q) => q.id === id)!)); } catch { proposal = set(this.get(id)); }
      return { applied: false as const, proposal, reason };
    };
    // a section replaced without the version the agent read could replace a change made since unseen: it waits
    if (p.section && !p.create && !p.baseVersion) return wait(SECTION_NEEDS_VERSION, 'the agent replaces a section without the version of the note it read, so a change made since could be replaced unseen. Nothing was written.');
    const refusal = this.canonicalRefusal(p.targetNotePath);
    if (refusal) return wait(`${refusal} Nothing was written.`);
    try {
      this.store.mutate((s) => {
        const x = s.memoryProposals.find((q) => q.id === id)!;
        x.status = 'approved';
        x.statusDetail = 'Approved by your standing choice: your agents\' changes are applied at once.';
        x.updatedAt = nowIso();
      });
      const res = this.apply(id, 'canonical', 'standing');
      return { applied: true, proposal: res.proposal, writtenPath: res.writtenPath!, ...(res.problem ? { problem: res.problem } : {}) };
    } catch (error) {
      const message = (error as Error).message, now = this.get(id);
      // written, then a later step failed: it is applied, and said to be, never "nothing changed"
      if (now.status === 'applied') return { applied: true, proposal: now, writtenPath: resolveUnderRoot(this.config.vaultPath!, now.targetNotePath), problem: message };
      // the queue's own refusals are sentences for the agent; anything else is an error on this PC, kept for the owner
      return OWN_REFUSALS.includes((error as ErrWithCode).code ?? '') ? wait(message) : wait(PC_ERROR, message);
    }
  }

  /**
   * Undo a change applied to the vault itself (2026-11-10): restores the version it replaced through the vault's restore
   * (which keeps what it replaces in turn), or removes the note it created, only while the note is still exactly what
   * that change wrote; otherwise it refuses with a sentence and writes nothing. The proposal is then marked undone and
   * kept. Only the owner's route calls this.
   */
  undo(id: string): { proposal: MemoryProposal; action: 'restore' | 'remove' } {
    const p = this.get(id);
    if (p.status === 'undone') throw coded('This change was undone already.', 'CONFLICT');
    if (p.status !== 'applied' || p.appliedTo !== 'canonical') throw coded('Only a change applied to the vault itself can be undone.', 'CONFLICT');
    if (typeof p.versionId !== 'string') throw coded('This change replaced nothing the vault\'s history kept, so there is nothing to undo.', 'CONFLICT');
    if (!this.vault.available || !this.vault.history) throw coded('The vault or its history store is not available here, so nothing can be undone. Nothing was written.', 'UNAVAILABLE');
    const who = { ...VAULT_WHO.app('memory-proposals'), proposal: p.id, undo: true };
    const version = this.vault.versions(who, p.targetNotePath).find((v) => v.id === p.versionId);
    if (!version) throw coded('The version this change replaced is no longer in the vault\'s history (its limits drop the oldest), so it cannot be undone. Nothing was written.', 'NOT_FOUND');
    // what restoring would do, from the note's bytes on disk now: an undo never replaces a change made after this one
    const plan = this.vault.restore(who, p.targetNotePath, version.id, '', { dryRun: true });
    if ('ok' in plan) throw coded(`${plan.message} Nothing was written.`, 'UNAVAILABLE');
    if (plan.from !== version.replacedBy) throw coded(`${p.targetNotePath} ${plan.from === null ? 'is no longer there' : 'changed'} since this change was applied, so undoing it would lose what happened since. Nothing was written.`, 'CONFLICT');
    const done = this.vault.restore(who, p.targetNotePath, version.id, `undo of proposal ${p.id}`);
    if ('ok' in done) throw coded(`${done.message} Nothing was written.`, 'UNAVAILABLE');
    if (done.result && !done.result.ok) throw coded(done.result.message, done.result.kind === 'conflict' ? 'CONFLICT' : 'UNAVAILABLE');
    const action = done.action === 'remove' ? 'remove' : 'restore';
    const proposal = this.store.mutate((s) => {
      const x = s.memoryProposals.find((q) => q.id === id)!;
      x.status = 'undone';
      x.undoneAt = nowIso();
      x.undoVersionId = done.result?.ok ? done.result.versionId : null;
      x.statusDetail = action === 'remove' ? 'Undone: the note this change created was removed. Its text is kept in the vault\'s history.' : 'Undone: the note is back to the version before this change. The version it had is kept in the vault\'s history.';
      x.updatedAt = nowIso();
      return x;
    });
    return { proposal, action };
  }

  /** Re-base a stale proposal onto the current revision (keeps proposed text and reason). */
  rebase(id: string): MemoryProposal {
    const p = this.get(id);
    if (p.status === 'undone') throw coded(UNDONE_KEPT, 'CONFLICT');
    if (p.appliedBy === 'direct') throw coded('This is a change made to the note while an agent\'s turn ran, not a proposal: there is nothing to re-base.', 'CONFLICT');
    // an applied proposal made back into a waiting one could be applied a second time
    if (p.status === 'applied') throw coded('Proposal already applied', 'CONFLICT');
    const live = this.readTarget(p.targetNotePath, 'scratch') ?? this.readTarget(p.targetNotePath, 'canonical');
    if (!live) throw Object.assign(new Error('Target note not found'), { code: 'NOT_FOUND' });
    return this.store.mutate((s) => {
      const x = s.memoryProposals.find((q) => q.id === id)!;
      x.baseHash = live.sha256;
      const span = x.section ? extractSection(live.raw.replace(/\r\n/g, '\n'), x.section) : undefined;
      x.originalExcerpt = span ? span.text : x.originalExcerpt;
      x.status = 'proposed';
      x.statusDetail = `Re-based onto revision ${live.sha256.slice(0, 12)} at ${nowIso()}; review again before applying.`;
      x.updatedAt = nowIso();
      return x;
    });
  }

  /**
   * Why an approved proposal cannot be written into the vault itself (undefined: it can), the one place this is said.
   * The vault is written only with its history store there, so every change keeps the version it replaced, and only to
   * a note (noteRefusal: never Obsidian's own folders, a dot-folder or a file that is not a note). Where, depends on the
   * owner's standing choice (2026-11-10): with it on ('apply'), any note of the vault; with it off ('ask'), only a note
   * in a folder he made editable in Settings, Note editing, or anywhere the configuration's own switch allows.
   */
  canonicalRefusal(relPath: string): string | undefined {
    if (!this.vault.available) return 'The vault is not available.';
    if (!this.vault.history) return 'Writing the vault needs its history store, which keeps the version each change replaces, and it is not set up here.';
    const notNote = noteRefusal(relPath);
    if (notNote) return notNote;
    // The owner’s decision (2026-11-10, kept at the review): with "Apply at once" on, any note of the vault, and the folders
    // ticked in Vault editing limit neither his agents' changes nor what he applies by hand; it follows from his choice
    // to have everything applied at once. With it off, the folder rule below governs as before.
    if (this.standing() === 'apply') return undefined;
    if (this.config.memory.canonicalWritesEnabled) return undefined;
    const at = relPath.replace(/\\/g, '/').toLowerCase(), editable = this.store.state.preferences.vaultWritable ?? [];
    if (editable.some((folder) => at.startsWith(`${folder.replace(/\\/g, '/').toLowerCase()}/`))) return undefined;
    return `${relPath} is not in a notes folder you made editable. Tick its folder in Settings, Note editing, then apply again, or apply it to the scratch copy.`;
  }

  /** A note's text as it was at a version the vault's history kept, by the hash of its bytes then; undefined when not kept. */
  private keptText(relPath: string, bytesHash: string): string | undefined {
    if (!this.vault.history) return undefined;
    try {
      const v = this.vault.versions(VAULT_WHO.app('memory-proposals'), relPath).find((x) => x.existed && x.hash === bytesHash);
      const bytes = v ? this.vault.history.content(v) : undefined;
      return bytes ? bytes.toString('utf8') : undefined;
    } catch {
      return undefined;
    }
  }

  get(id: string): MemoryProposal {
    const p = this.store.state.memoryProposals.find((x) => x.id === id);
    if (!p) throw Object.assign(new Error('Proposal not found'), { code: 'NOT_FOUND' });
    return p;
  }

  /** Read the note from the scratch vault (if a copy exists) or the canonical vault. */
  readTarget(relPath: string, where: 'scratch' | 'canonical'): { raw: string; sha256: string; absPath: string; /** The hash of the note's bytes, which the vault's write compares (the vault itself only). */ hash?: string } | undefined {
    if (where === 'scratch') {
      const abs = resolveUnderRoot(this.config.memory.scratchVaultDir, relPath);
      if (!fs.existsSync(abs)) return undefined;
      const raw = fs.readFileSync(abs, 'utf8');
      return { raw, sha256: sha256Text(raw), absPath: abs };
    }
    if (!this.vault.available) return undefined;
    try {
      const note = this.vault.readNote(VAULT_WHO.app('memory-proposals'), relPath);
      return { raw: note.raw, sha256: note.sha256, absPath: resolveUnderRoot(this.vault.root!, relPath), hash: note.hash };
    } catch {
      return undefined;
    }
  }
}

const UNDONE_KEPT = 'This change was applied and undone; its record is kept as it is. Propose it again to apply it.';
/** What the agent is told when its section replacement carries no version (review, 2026-11-10). */
export const SECTION_NEEDS_VERSION = 'A section replacement is applied at once only with the version of the note you read, so that a change made since is never replaced unseen. To have it applied at once, read the note again (vault_read) and propose it with the version that gives.';
/** What the agent is told of an error on the PC; the owner reads the error itself in Memory review. */
const PC_ERROR = 'Lattice Aspect could not write the note because of an error on this PC; the owner sees what it was in Memory review.';
/** The codes apply() gives its own refusals, each a sentence that can be said to the agent as it is. */
const OWN_REFUSALS = ['STALE', 'UNAVAILABLE', 'NOT_FOUND', 'UNSUPPORTED', 'NOT_APPROVED', 'CONFLICT'];

/**
 * Why a vault path is not a note the app may write for a proposal (undefined: it is one): it must end in a note's
 * extension (.md, .markdown, .txt) and no part of it may be a dot-folder or dot-file (.obsidian, .git, .trash and the
 * like). The vault's one write refuses the same by itself; this says it before anything is approved.
 */
export function noteRefusal(relPath: string): string | undefined {
  const segments = String(relPath ?? '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (!segments.length) return 'Name a note.';
  if (segments.some((s) => s.startsWith('.'))) return `${relPath} is in Obsidian's own folders or a hidden folder (.obsidian, .git, .trash and the like), which are never written.`;
  if (!NOTE_EXTS.includes(path.extname(segments[segments.length - 1]!).toLowerCase())) return `${relPath} is not a note (${NOTE_EXTS.join(', ')}); only notes are written.`;
  return undefined;
}

/** Pure function: produce the new note text for a proposal, preserving everything outside the targeted section. */
export function applyProposalText(raw: string, p: Pick<MemoryProposal, 'section' | 'proposedText'>): string {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const normalized = raw.replace(/\r\n/g, '\n');
  const proposed = p.proposedText.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  let lines = normalized.split('\n');
  if (p.section) {
    const span = extractSection(normalized, p.section);
    if (span) {
      const replacement = proposed.split('\n');
      // Keep a blank line after the section if the original had one.
      const trailingBlank = span.endLine < lines.length && lines[span.endLine - 1] === '' ? [''] : [];
      lines = [...lines.slice(0, span.startLine), ...replacement, ...trailingBlank, ...lines.slice(span.endLine)];
    } else {
      // Section not found: append as a new section at the end.
      lines = [...trimTrailingBlank(lines), '', ...proposed.split('\n')];
    }
  } else {
    lines = [...trimTrailingBlank(lines), '', ...proposed.split('\n')];
  }
  let out = lines.join('\n');
  // Bump `updated:` inside the frontmatter block only, if present.
  const today = new Date().toISOString().slice(0, 10);
  out = out.replace(/^(---\n[\s\S]*?)(^updated:\s*)([^\n]*)(\n[\s\S]*?^---)/m, (_m, a, b, _c, d) => `${a}${b}${today}${d}`);
  if (!out.endsWith('\n')) out += '\n';
  return eol === '\r\n' ? out.replace(/\n/g, '\r\n') : out;
}

/** A new note's text: the proposed text as it is, ending in one line break. */
export function newNoteText(p: Pick<MemoryProposal, 'proposedText'>): string {
  return `${p.proposedText.replace(/\r\n/g, '\n').replace(/\n+$/, '')}\n`;
}

/**
 * Whether a proposal written against an earlier revision can be applied onto the note as it is now without losing
 * anything: text added at the end always can; a section can when it still reads exactly as it did when the proposal
 * was written (or was not there then and is not there now, so the text is added as a new section).
 */
export function appliesCleanly(raw: string, p: Pick<MemoryProposal, 'section' | 'originalExcerpt'>): boolean {
  if (!p.section) return true;
  const span = extractSection(raw.replace(/\r\n/g, '\n'), p.section), was = p.originalExcerpt.replace(/\r\n/g, '\n');
  return span ? span.text === was : was === '';
}

function trimTrailingBlank(lines: string[]): string[] {
  const out = [...lines];
  while (out.length && out[out.length - 1]!.trim() === '') out.pop();
  return out;
}

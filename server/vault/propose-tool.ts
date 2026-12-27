import path from 'node:path';
import { z } from 'zod';
import type { HostTool } from '../agents/managed/host-tools.js';
import { redactSecrets } from '../agents/redact.js';
import type { ErrWithCode } from '../lib/http.js';
import { noteRefusal, type MemoryService } from '../memory.js';
import type { Store } from '../store.js';
import type { Decision } from '../../shared/trust.js';
import type { ManagedSession } from '../../shared/unified.js';
import { runtimeLabel } from '../../shared/identity.js';
import type { VaultArea } from '../../shared/vault-areas.js';
import { takesAppTools, type VaultToolDeps } from './agent-tools.js';
import { NOTE_EXTS } from './types.js';

/**
 * vault_propose (upgrade plan 2.4, 2026-11-10): how an agent the app runs asks for a change to the owner's notes. It
 * files a proposal in the app's review queue (server/memory.ts) and changes nothing in the vault by itself. The owner
 * reviews it, approves or rejects it, and the app applies an approved one through the vault service's one write, which
 * keeps the version it replaces. An agent whose approvals are Trusted and that the owner's grants let change the notes
 * (TrustService.writesVaultDirectly; the owner, 2026-11-10; docs/TRUST-MODEL.md, rule 7) may also change a note directly
 * with its own tools (vault/direct-writes.ts lists each such change after its turn); this tool stays there for it too,
 * and its description says so.
 *
 * The call is decided by the trust model as `propose` on the note's resolved path. Nothing allows it by default: it
 * needs a grant from the owner (the standing "whole vault" choice gives it to every agent the app runs). A refusal is
 * recorded and nothing is filed. A proposal carries who filed it from the session's own record, never from its words;
 * its text passes the redactor first, since the vault holds no secrets.
 *
 * The owner's standing choice for his agents' changes (2026-11-10; trust/writeback.ts): while it is 'apply', an allowed
 * proposal, once filed, is approved by that choice and applied to the note in the same call (MemoryService.applyAtOnce:
 * the same one write, keeping the version it replaces, undoable from Memory review). One that cannot be applied writes
 * nothing, waits for the owner, and the answer says why. Through this tool the agent writes no file itself, and nothing
 * it sends can set the choice, approve or apply: those are read from the app's own state, never from the call.
 */
export const PROPOSE_LIMITS = { textChars: 20_000, reasonChars: 600, openPerAgent: 20 } as const;

export interface ProposeDeps extends VaultToolDeps { memory: MemoryService; store: Store }

// Lean deliveries (2026-11-13): the definition goes with every model call, so its words are what calling it right needs,
// each rule said once (the section's check against the version is in the tool's description and here, nowhere else).
const input = z.object({
  path: z.string().trim().min(1).max(1024).describe('The note\'s path in the vault (with "new": true, the new note\'s path)'),
  text: z.string().min(1).max(PROPOSE_LIMITS.textChars).describe('Markdown exactly as it should read: text to add at the end, the section replacing the old one (heading line included), or the whole new note'),
  section: z.string().trim().min(1).max(300).optional().describe('Replace the section under this exact heading; leave out to add at the end'),
  new: z.boolean().optional().describe('The note does not exist yet; text is the whole note'),
  version: z.string().trim().regex(/^[a-f0-9]{64}$/).optional().describe('The "version" your last vault_read of the note gave; the section you replace is checked against it, so a change made since is never replaced unseen'),
  reason: z.string().trim().min(8).max(PROPOSE_LIMITS.reasonChars).describe('Why, in a sentence or two, for the owner who reviews it'),
});

/** The tool for one session of a runtime that takes the app's own tools, while there is a vault; otherwise none. */
export function vaultProposeFor(deps: ProposeDeps & { enabled: boolean }, session: ManagedSession, turn: { actionId?: string } = {}): HostTool[] {
  if (!deps.enabled || !deps.vault.available || !takesAppTools(session)) return [];
  const { trust, files, memory, store } = deps;
  // said as the owner's choice stands when the turn starts; the answer to each call says what actually happened
  const atOnce = memory.standing() === 'apply';
  // whether this agent may also change notes directly this turn (Trusted, and the owner's grant), said in the description
  let direct = false;
  try { direct = !!deps.vault.history && trust.writesVaultDirectly(session); } catch { direct = false; }
  const tool: HostTool<typeof input> = {
    name: 'vault_propose',
    description: `Propose a change to one of the owner's notes: add text at the end, replace one section, or a new note. ${atOnce ? 'The owner has his agents\' changes applied at once: an allowed proposal is written straight away, the version it replaced kept, and he can undo it; one that cannot be applied waits for his review, as the answer says.' : 'Nothing is written by this: the owner reviews each proposal and Lattice Aspect applies the ones he approves.'} For what should outlast this conversation (a decision, a status, a lesson); vault_read the note first so your text fits. A section replacement needs the version from your last vault_read of the note. Never put a password, token or key in a proposal.${direct ? ' You may also change a note directly with your own file tools (each change is listed for him after the turn and can be undone); use this tool for a change he should review first.' : ''}`,
    input,
    run: (args, ctx) => {
      const principal = trust.agent(session), via = { kind: 'tool' as const, tool: 'vault_propose', ref: ctx.callId };
      const note = (p: string, area: VaultArea, decision: Decision, error?: { code?: string; reason: string }) => { try { trust.record({ asked: principal, for: principal, action: 'propose', via, area, decision, paths: [p], ...(error ? { error } : {}) }); } catch { /* the refusal is what matters */ } };
      let rel: string;
      try { rel = files.resolve('vault', args.path).rel; } catch (error) {
        note(args.path, trust.area(args.path), { allow: false, code: 'invalid', grantable: false, reason: `The file service refused the path: ${(error as Error).message}` });
        throw new Error(`That is not a note in the vault: ${(error as Error).message}`);
      }
      // a new note without an ending is a Markdown note; anything that is not a note is refused before it is decided
      if (args.new && !path.extname(rel)) rel = `${rel}.md`;
      if (!NOTE_EXTS.includes(path.extname(rel).toLowerCase())) throw new Error(`A note ends in ${NOTE_EXTS.join(', ')}.`);
      // never Obsidian's own folders, a dot-folder or a dot-file: the same rule the queue applies (memory.ts noteRefusal)
      const notNote = noteRefusal(rel);
      if (notNote) throw new Error(notNote);
      const { area, decision } = trust.vault({ principal, path: rel, action: 'propose', tool: 'vault_propose' });
      if (!decision.allow) {
        note(rel, area, decision);
        throw new Error(`${decision.reason}${decision.grantable ? ' Only the owner can allow it: say in your reply what you would have proposed.' : ''}`);
      }
      const open = memory.list().filter((p) => p.by?.id === session.id && (p.status === 'proposed' || p.status === 'approved' || p.status === 'stale')).length;
      if (open >= PROPOSE_LIMITS.openPerAgent) throw new Error(`${open} of your proposals are still waiting for the owner. Wait for those to be reviewed before filing more.`);
      // recorded before the proposal exists: no record, no proposal
      trust.record({ asked: principal, for: principal, action: 'propose', via, area, decision, paths: [rel], bytes: Buffer.byteLength(args.text), excerpt: redactSecrets(args.reason) });
      const label = `${runtimeLabel(session.provider)} · ${session.title}`.slice(0, 100);
      let filed: ReturnType<MemoryService['create']>;
      try {
        filed = memory.create({
          targetNotePath: rel, section: args.new ? null : args.section ?? null, proposedText: redactSecrets(args.text), reason: redactSecrets(args.reason), source: { origin: 'agent', name: label },
          by: { kind: 'agent', id: session.id, runtime: session.provider, title: session.title.slice(0, 120), ...(turn.actionId ? { actionId: turn.actionId } : {}) }, ...(args.new ? { create: true } : {}), ...(args.version && !args.new ? { baseVersion: args.version } : {}),
        });
      } catch (error) {
        const code = (error as ErrWithCode).code;
        note(rel, area, decision, { ...(code ? { code } : {}), reason: (error as Error).message });
        throw new Error(code === 'NOT_FOUND' ? `There is no note at ${rel}. To propose a new note there, pass "new": true.` : (error as Error).message);
      }
      const history = (type: string, summary: string, payload?: Record<string, unknown>) => { try { store.appendEvent({ type, entityType: 'memory', entityId: filed.id, ...(session.projectId ? { projectId: session.projectId } : {}), actor: { kind: 'agent', name: label }, summary, ...(payload ? { payload } : {}) }); } catch { /* the history never undoes the proposal */ } };
      history('memory.proposed', `Proposed for ${rel}: ${filed.reason.slice(0, 160)}`);
      const kind = filed.create ? 'new note' : filed.section ? `replace section "${filed.section}"` : 'add at the end';
      // the owner's standing choice, read from the app's own state at this moment and never from the call; applied at once
      // only when the tool told the agent so at the turn's start, so an agent told that nothing is written is never written
      if (atOnce && memory.standing() === 'apply') {
        let done: ReturnType<MemoryService['applyAtOnce']>;
        // the proposal is filed whatever happens here: a refusal is said to the agent, never thrown past the filing
        try { done = memory.applyAtOnce(filed.id); } catch (error) { done = { applied: false, proposal: memory.get(filed.id), reason: (error as Error).message }; }
        if (done.applied) {
          history('memory.applied', `Applied at once by your standing choice: ${rel}`, { versionId: done.proposal.versionId ?? null, appliedBy: 'standing', ...(done.problem ? { problem: done.problem.slice(0, 600) } : {}) });
          // a write of the bytes the note already had changes nothing and keeps no version
          const said = done.proposal.versionId === null ? `The note already read that way: ${rel}. Nothing was changed.` : `The note was updated: ${rel}. The owner chose to have his agents' changes applied at once; the version it replaced is kept and he can undo it.`;
          return JSON.stringify({ format: 'agentic-vault/1', proposal: filed.id, state: 'applied', path: rel, kind, note: done.problem ? `${said} Lattice Aspect could not finish its own records of the change (the owner sees why in Memory review); the change is made, so do not propose it again.` : said });
        }
        history('memory.waiting', `Not applied at once, waits for you: ${rel}. ${done.reason}`.slice(0, 600));
        return JSON.stringify({ format: 'agentic-vault/1', proposal: filed.id, state: done.proposal.status, path: rel, kind, note: `Not applied: ${done.reason} It is filed for the owner's review instead; nothing in the vault has changed. Carry on; do not wait for it.` });
      }
      return JSON.stringify({ format: 'agentic-vault/1', proposal: filed.id, state: 'proposed', path: rel, kind, note: 'Filed for the owner\'s review. Nothing in the vault has changed, and it will not until they approve it. Carry on; do not wait for it.' });
    },
  };
  return [tool as unknown as HostTool];
}

import { Check, Download, RefreshCw, Undo2 } from 'lucide-react';
import type { MemoryProposal } from '@shared/types';
import type { Backend } from '@shared/unified';
import { RUNTIME_NAME, runtimeLabel } from '@shared/identity';
import { LineDiff, fmtDate } from './ui';

/**
 * One memory proposal as the review dialog draws it (upgrade plan 2.4): pure views over props, so they can be drawn
 * without the store. An agent the app runs files a proposal with vault_propose; the owner approves it and applies it,
 * to the vault itself (only in folders made editable, keeping the version it replaces) or to the scratch copy. With his
 * standing choice on (2026-11-10, Settings, "Changes to your notes") an allowed proposal is applied at once instead; the
 * changes applied to the vault are listed newest first, each with an Undo while it can be undone. A change made to a note
 * while a Trusted agent's turn ran (the owner, 2026-11-10; server/vault/direct-writes.ts) is listed there too: as "changed
 * directly by" only when that runtime's own tool calls named the note, otherwise as changed during the turn, with no author.
 */

const agentName = (t: { runtime: string; title?: string }) => [t.runtime in RUNTIME_NAME ? runtimeLabel(t.runtime as Backend) : t.runtime, t.title].filter(Boolean).join(' · ');

/** "Filed by Claude · Builder" when an agent the app runs filed it (read from the service's record, never the proposal's
 * words). For a change while a Trusted agent's turn ran (review of 2026-11-10): "Changed directly by Grok · Builder" only when
 * its runtime's own tool calls named the note; "Changed directly while Grok · A and Claude · B ran at once" when both
 * named it; otherwise no author: "Changed during the turn of …" (or "while … ran at once"), and "Changed since the turn of
 * … that did not finish" for a turn an earlier run of the app never saw end. */
export function filedBy(p: Pick<MemoryProposal, 'by' | 'direct'>): string | undefined {
  const d = p.direct;
  if (d) {
    const during = d.during.map(agentName), by = d.unfinished ? [] : (d.by ?? []).map((t) => `${agentName(t)}${t.through === 'subagent' ? ' through a subagent' : ''}`);
    if (d.unfinished) return `Changed since the turn${during.length > 1 ? 's' : ''} of ${during.join(' and ')} that did not finish (who changed it cannot be told)`;
    if (by.length === 1) return `Changed directly by ${by[0]}`;
    if (by.length > 1) return `Changed directly while ${by.join(' and ')} ran at once (which one cannot be told)`;
    return d.together ? `Changed while ${during.join(' and ')} ran at once (who changed it cannot be told)` : `Changed during the turn of ${during[0] ?? 'an agent'} (who changed it cannot be told)`;
  }
  if (!p.by) return undefined;
  return `Filed by ${agentName(p.by)}`;
}

/** Waiting for the owner: proposed, or stale (the note changed under it and it needs a re-base). */
export const waitingProposals = (proposals: readonly MemoryProposal[] | undefined): number => (proposals ?? []).filter((m) => m.status === 'proposed' || m.status === 'stale').length;

/** What each state of a change to a note is called and which signal it carries (the owner, 2026-11-12: told apart at a
 * glance). Amber waits for the owner; green is done; red needs him to look; grey is closed. Exported for its test. */
export const PROPOSAL_STATE: Record<MemoryProposal['status'], { label: string; tone: 'wait' | 'done' | 'look' | 'closed'; about: string }> = {
  proposed: { label: 'Waiting for you', tone: 'wait', about: 'Proposed and not applied: it waits for your approval.' },
  approved: { label: 'Approved', tone: 'done', about: 'You approved it. It has not been written to the note yet.' },
  applied: { label: 'Applied', tone: 'done', about: 'Written to the note.' },
  stale: { label: 'Out of date', tone: 'look', about: 'The note changed since this was proposed, so it cannot be applied as it is.' },
  rejected: { label: 'Rejected', tone: 'closed', about: 'You turned it down. Nothing was written.' },
  undone: { label: 'Undone', tone: 'closed', about: 'It was applied and then taken back: the note is as it was before.' },
};

export function ProposalStatus({ status }: { status: MemoryProposal['status'] }) {
  const s = PROPOSAL_STATE[status] ?? { label: status, tone: 'closed' as const, about: '' };
  return <span className={`badge mem-state ${s.tone}`} title={s.about}>{s.label}</span>;
}

/** A change applied to the vault itself that the service can undo: it kept the version the change replaced. */
export const canUndo = (p: Pick<MemoryProposal, 'status' | 'appliedTo' | 'versionId'>): boolean => p.status === 'applied' && p.appliedTo === 'canonical' && typeof p.versionId === 'string';

/**
 * The changes Undo is offered for: per note, only the newest change applied to the vault and not undone, since the
 * service undoes a change only while the note is still what it wrote (an older one waits until the newer is undone).
 */
export const undoableIds = (proposals: readonly MemoryProposal[]): Set<string> => {
  const newest = new Map<string, MemoryProposal>();
  for (const p of proposals) {
    if (p.status !== 'applied' || p.appliedTo !== 'canonical') continue;
    const at = newest.get(p.targetNotePath);
    if (!at || (p.appliedAt ?? p.updatedAt) >= (at.appliedAt ?? at.updatedAt)) newest.set(p.targetNotePath, p);
  }
  return new Set([...newest.values()].filter(canUndo).map((p) => p.id));
};

/** How it was applied: by the owner's standing choice, by his own click (before 2026-11-10 only he applied), or with no
 * proposal at all while a Trusted agent's turn ran (the owner, 2026-11-10): "directly" only when its own calls named the note. */
export const appliedHow = (p: Pick<MemoryProposal, 'appliedBy' | 'direct'>): string => {
  if (p.appliedBy !== 'direct') return p.appliedBy === 'standing' ? 'applied at once' : 'applied by you';
  const what = p.direct?.change === 'created' ? 'created' : p.direct?.change === 'removed' ? 'removed' : 'changed';
  return p.direct?.by?.length && !p.direct.unfinished ? `${what} directly` : `${what} during a turn`;
};

/** Waiting for the owner or decided without being applied: everything but what was applied or undone, as filed. */
export const reviewProposals = (proposals: readonly MemoryProposal[]): MemoryProposal[] => proposals.filter((m) => m.status !== 'applied' && m.status !== 'undone');

/** The changes applied (and those undone since), newest first. */
export const appliedChanges = (proposals: readonly MemoryProposal[]): MemoryProposal[] =>
  proposals.filter((m) => m.status === 'applied' || m.status === 'undone').sort((a, b) => (b.appliedAt ?? b.updatedAt).localeCompare(a.appliedAt ?? a.updatedAt));

/** A change applied: its note, who filed it, when, how it was applied, and Undo while it can be undone. */
export function AppliedChangeRow({ p, selected, onSelect, onUndo }: { p: MemoryProposal; selected: boolean; onSelect: () => void; onUndo?: () => void }) {
  return (
    <div className={`cp-row mem-row ${PROPOSAL_STATE[p.status]?.tone ?? 'closed'} ${selected ? 'selected' : ''}`} onClick={onSelect}>
      <div className="t">
        <ProposalStatus status={p.status} />
        <span className="truncate">{p.targetNotePath.split('/').pop()}</span>
        {p.create ? <span className="badge info">New note</span> : null}
        {p.direct?.change === 'removed' ? <span className="badge info">Removed</span> : null}
        {onUndo && canUndo(p) ? (
          <button className="btn sm ghost" title="Put the note back as it was before this change. Refused if the note changed since." onClick={(e) => { e.stopPropagation(); onUndo(); }}>
            <Undo2 /> Undo
          </button>
        ) : null}
      </div>
      <div className="m">
        <span>{filedBy(p) ?? p.source.name}</span>
        <span>{fmtDate(p.appliedAt ?? p.updatedAt)}</span>
        <span>{appliedHow(p)}{p.appliedTo === 'scratch' ? ' (scratch copy)' : ''}</span>
        {p.status === 'undone' && p.undoneAt ? <span>undone {fmtDate(p.undoneAt)}</span> : null}
      </div>
    </div>
  );
}

/** The proposal in the queue's list: its status, its note, and who filed it. */
export function ProposalListRow({ p, selected, onSelect }: { p: MemoryProposal; selected: boolean; onSelect: () => void }) {
  return (
    <div className={`cp-row mem-row ${PROPOSAL_STATE[p.status]?.tone ?? 'closed'} ${selected ? 'selected' : ''}`} onClick={onSelect}>
      <div className="t">
        <ProposalStatus status={p.status} />
        <span className="truncate">{p.targetNotePath.split('/').pop()}</span>
        {p.create ? <span className="badge info">New note</span> : null}
      </div>
      <div className="m">
        <span>{p.create ? 'whole note' : p.section ?? 'append'}</span>
        <span>{fmtDate(p.updatedAt)}</span>
        <span>{filedBy(p) ?? p.source.name}</span>
      </div>
    </div>
  );
}

export interface ProposalDetailProps {
  p: MemoryProposal;
  preview?: { current: string; next: string; stale: boolean };
  previewErr?: string;
  /** The sentence the service gave when it refused to apply this proposal, shown as given. */
  refusal?: string;
  onApprove: () => void;
  onReject: () => void;
  onApplyVault: () => void;
  onApplyScratch: () => void;
  onUnapprove: () => void;
  onRebase: () => void;
  /** Undo a change applied to the vault (2026-11-10); shown only while it can be undone. */
  onUndo?: () => void;
  exportUrl: string;
}

/** The selected proposal: who filed it and why, the change as a diff, and what can be done with it now. */
export function ProposalDetail({ p, preview, previewErr, refusal, onApprove, onReject, onApplyVault, onApplyScratch, onUnapprove, onRebase, onUndo, exportUrl }: ProposalDetailProps) {
  const filer = filedBy(p);
  return (
    <div>
      <div className="row wrap" style={{ marginBottom: 8 }}>
        <ProposalStatus status={p.status} />
        {p.create ? <span className="badge info">New note</span> : null}
        <b className="small">{p.targetNotePath}</b>
        {p.create || p.direct ? null : <span className="tiny faint mono">base {p.baseHash.slice(0, 12)}</span>}
        {p.direct ? (preview?.stale && p.status === 'applied' ? <span className="badge danger">note changed since</span> : null) : preview?.stale ? <span className="badge danger">target changed since proposal</span> : preview && !p.create ? <span className="badge ok">revision matches</span> : null}
      </div>
      <div className="small" style={{ marginBottom: 6 }}>
        <b>Reason:</b> {p.reason} <span className="faint">· {filer ?? `proposed by ${p.source.origin}/${p.source.name}`}</span>
        {p.status === 'applied' || p.status === 'undone' ? <span className="faint"> · {appliedHow(p)}{p.appliedAt ? ` ${fmtDate(p.appliedAt)}` : ''}</span> : null}
      </div>
      {/* the service also keeps a refusal as the proposal's detail: said once, beside the button that was refused */}
      {p.statusDetail && p.statusDetail !== refusal ? <div className="small muted" style={{ marginBottom: 6 }}>{p.statusDetail}</div> : null}
      {previewErr ? <div className="small" style={{ color: 'var(--danger)' }}>{previewErr}</div> : null}
      {preview ? <LineDiff a={preview.current} b={preview.next} /> : previewErr ? null : <div className="faint small">Loading preview…</div>}
      <div className="row wrap" style={{ marginTop: 10 }}>
        {p.status === 'proposed' ? (
          <>
            <button className="btn primary sm" onClick={onApprove}>
              <Check /> Approve
            </button>
            <button className="btn sm danger" onClick={onReject}>
              Reject
            </button>
          </>
        ) : null}
        {p.status === 'approved' ? (
          <>
            <button className="btn primary sm" title="Write the note in your notes folder, keeping the version it replaces: in folders ticked in Settings > Note editing, or any note while your agents’ changes are applied at once." onClick={onApplyVault}>
              Apply to your notes
            </button>
            <button className="btn sm" title="Write it to the scratch copy only. Your notes folder isn’t touched." onClick={onApplyScratch}>
              Apply to scratch copy
            </button>
            <button className="btn sm ghost" onClick={onUnapprove}>
              Un-approve
            </button>
          </>
        ) : null}
        {onUndo && canUndo(p) ? (
          <button className="btn sm" title="Put the note back as it was before this change. Refused if the note changed since." onClick={onUndo}>
            <Undo2 /> Undo
          </button>
        ) : null}
        {!p.direct && (p.status === 'stale' || (preview?.stale && p.status !== 'applied' && p.status !== 'undone')) ? (
          <button className="btn sm" onClick={onRebase}>
            <RefreshCw /> Re-base onto current note
          </button>
        ) : null}
        {p.direct ? null : (
          <a className="btn sm ghost" href={exportUrl} download>
            <Download /> Export proposal (.md)
          </a>
        )}
      </div>
      {refusal ? (
        <div className="small" role="alert" style={{ color: 'var(--danger)', marginTop: 8 }}>
          {refusal}
        </div>
      ) : null}
    </div>
  );
}

/** The key above Memory review's list: what each colour means, in the order the owner acts on them. */
export function ProposalKey() {
  const shown: Array<MemoryProposal['status']> = ['proposed', 'stale', 'applied', 'undone'];
  return <div className="mem-key" aria-label="What the colours mean">{shown.map((s) => <span key={s} className={`badge mem-state ${PROPOSAL_STATE[s].tone}`} title={PROPOSAL_STATE[s].about}>{PROPOSAL_STATE[s].label}</span>)}</div>;
}

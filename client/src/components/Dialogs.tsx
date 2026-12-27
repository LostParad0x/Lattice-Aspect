import { useEffect, useRef, useState } from 'react';
/** How often Memory review reloads the listed changes to notes while it is open. */
export const MEMORY_REVIEW_RELOAD_MS = 20_000;
import type { ProjectKind } from '@shared/types';
import { api, type VaultNote, type VaultNoteSummary } from '../api';
import { useApp, useWs, type Modal as ModalKind } from '../store';
import { Markdown, Modal, fmtDate } from './ui';
import { AppliedChangeRow, ProposalDetail, ProposalListRow, appliedChanges, reviewProposals, undoableIds, ProposalKey } from './MemoryProposal';
import { trustApi } from '../trust/api';
import { HandoffDialog } from '../orchestration/HandoffDialog';
import { CarryOnDialog } from '../agents/CarryOn';
import { FolderField } from '../setup/FolderField';

// ---------------- Project ----------------
export function ProjectDialog({ projectId, suggestedName, onClose }: { projectId?: string; suggestedName?: string; onClose: () => void }) {
  const ws = useWs();
  const run = useApp((s) => s.run);
  const openProject = useApp((s) => s.openProject);
  const confirm = useApp((s) => s.confirm);
  const existing = ws?.projects.find((p) => p.id === projectId);
  const [name, setName] = useState(existing?.name ?? suggestedName ?? '');
  const [kind, setKind] = useState<ProjectKind>(existing?.kind ?? 'code');
  const [description, setDescription] = useState(existing?.description ?? '');
  const [rootPath, setRootPath] = useState(existing?.rootPath ?? '');
  const [vaultNotePath, setVaultNotePath] = useState(existing?.vaultNotePath ?? '');
  const [notes, setNotes] = useState<VaultNoteSummary[]>([]);
  useEffect(() => {
    // the projects folder of this vault's own layout (data/config.json "vault.layout.projects"), not a name written here
    void api.vaultProjectNotes().then((r) => setNotes(r.notes)).catch(() => setNotes([]));
  }, []);
  const submit = async () => {
    const payload = { name: name.trim(), kind, description, rootPath: rootPath.trim() || undefined, vaultNotePath: vaultNotePath || undefined };
    if (existing) {
      const p = await run('Project saved', () => api.updateProject(existing.id, payload));
      if (p) onClose();
    } else {
      const p = await run('Project created', () => api.createProject(payload));
      if (p) {
        openProject(p.id);
        onClose();
      }
    }
  };
  const archive = async () => {
    if (!existing) return;
    if (!(await confirm(`Archive ${existing.name}?`, 'It leaves the project list and the Command view. Nothing on disk changes, and its agents stay in the Agents view.'))) return;
    const p = await run('Project archived', () => api.updateProject(existing.id, { archived: true }));
    if (p) onClose();
  };
  return (
    <Modal
      title={existing ? 'Edit project' : 'New project'}
      onClose={onClose}
      size="narrow"
      footer={
        <>
          {existing ? (
            <button className="btn ghost" onClick={() => void archive()}>
              Archive
            </button>
          ) : null}
          <span className="grow" />
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={!name.trim()} onClick={() => void submit()}>
            {existing ? 'Save' : 'Create'}
          </button>
        </>
      }
    >
      {suggestedName ? <p>An agent suggested this project. Review its name and choose its folder. Create registers the project in Lattice Aspect.</p> : null}
      <div className="field">
        <label className="label">Name</label>
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
      </div>
      <div className="field">
        <FolderField label="Folder" value={rootPath} placeholder="D:\Projects\my-project" onChange={setRootPath} />
        <div className="tiny faint" style={{ marginTop: 4 }}>
          Agents working in this folder, or editing files in it, count as working on the project.
        </div>
      </div>
      <div className="field">
        <label className="label">Project note in your notes folder</label>
        <select className="select" value={vaultNotePath} onChange={(e) => setVaultNotePath(e.target.value)}>
          <option value="">none</option>
          {notes.map((n) => (
            <option key={n.path} value={n.path}>
              {n.path}
            </option>
          ))}
        </select>
        <div className="tiny faint" style={{ marginTop: 4 }}>
          The summary reads this note, and the page links to the sections it cites. Lattice Aspect never writes to it.
        </div>
      </div>
      <div className="field">
        <label className="label">Description</label>
        <textarea className="textarea" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
      </div>
      <div className="field">
        <label className="label">Kind</label>
        <select className="select" value={kind} onChange={(e) => setKind(e.target.value as ProjectKind)}>
          <option value="code">code</option>
          <option value="non-code">non-code</option>
        </select>
      </div>
    </Modal>
  );
}

// ---------------- Vault note (read-only) ----------------
export function NoteDialog({ path, heading, onClose }: { path: string; heading?: string; onClose: () => void }) {
  const [note, setNote] = useState<VaultNote | undefined>();
  const [err, setErr] = useState<string | undefined>();
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setNote(undefined);
    setErr(undefined);
    api
      .vaultNote(path)
      .then(setNote)
      .catch((e) => setErr((e as Error).message));
  }, [path]);
  // open at the cited section
  useEffect(() => {
    if (!note || !heading) return;
    const want = heading.trim().toLowerCase();
    const hit = Array.from(bodyRef.current?.querySelectorAll<HTMLElement>('h1,h2,h3,h4') ?? []).find((h) => h.textContent?.trim().toLowerCase() === want);
    if (!hit) return;
    hit.classList.add('cited');
    hit.scrollIntoView({ block: 'start' });
  }, [note, heading]);
  return (
    <Modal
      title={path.split('/').pop()?.replace(/\.md$/, '') ?? path}
      onClose={onClose}
      size="wide"
      footer={
        <>
          <span className="tiny faint mono truncate">{path}</span>
          <span className="grow" />
          <span className="tiny faint">Read-only{note ? ` · changed ${fmtDate(note.mtime)}` : ''}</span>
          <button className="btn" onClick={onClose}>
            Close
          </button>
        </>
      }
    >
      {err ? <div className="small" style={{ color: 'var(--danger)' }}>{err}</div> : null}
      {!note && !err ? <div className="faint small">Loading the note…</div> : null}
      {note ? (
        <div className="note-body" ref={bodyRef}>
          <Markdown text={note.body} />
        </div>
      ) : null}
    </Modal>
  );
}

// ---------------- Memory review ----------------
export function MemoryDialog({ onClose }: { onClose: () => void }) {
  const ws = useWs();
  const run = useApp((s) => s.run);
  const ask = useApp((s) => s.ask);
  const health = useApp((s) => s.health);
  const proposals = ws?.memoryProposals ?? [];
  const [selected, setSelected] = useState<string | undefined>(proposals[0]?.id);
  const [preview, setPreview] = useState<{ current: string; next: string; stale: boolean; currentHash: string } | undefined>();
  const [previewErr, setPreviewErr] = useState<string | undefined>();
  const [creating, setCreating] = useState(false);
  const [notes, setNotes] = useState<VaultNoteSummary[]>([]);
  const [form, setForm] = useState({ targetNotePath: '', section: '', proposedText: '', reason: '' });
  const [headings, setHeadings] = useState<string[]>([]);
  const [refusal, setRefusal] = useState<{ id: string; text: string } | undefined>();
  // the owner's standing choice (Settings, "Changes to your notes"): with it on, his agents' changes are applied at once
  const [atOnce, setAtOnce] = useState(false);
  const toast = useApp((s) => s.toast);
  const refresh = useApp((s) => s.refresh);
  const p = proposals.find((x) => x.id === selected);
  const waiting = reviewProposals(proposals), applied = appliedChanges(proposals), undoable = undoableIds(proposals);
  // what an agent's turn changed is listed by the service, not by anything done in this page: load it when this opens and
  // keep it current while open (2026-11-12: a note an agent had just written was not listed here until the app restarted)
  useEffect(() => {
    const load = () => void refresh().catch(() => undefined);
    load();
    const timer = setInterval(load, MEMORY_REVIEW_RELOAD_MS);
    return () => clearInterval(timer);
  }, [refresh]);
  useEffect(() => {
    void trustApi.writeback().then((w) => setAtOnce(w.mode === 'apply')).catch(() => setAtOnce(false));
  }, []);
  useEffect(() => {
    if (!selected) return;
    setPreview(undefined);
    setPreviewErr(undefined);
    api
      .memoryPreview(selected)
      .then(setPreview)
      .catch((e) => setPreviewErr((e as Error).message));
  }, [selected, p?.status, p?.baseHash]);
  useEffect(() => {
    if (creating) void api.vaultNotes().then((r) => setNotes(r.notes)).catch(() => setNotes([]));
  }, [creating]);
  useEffect(() => {
    if (form.targetNotePath) void api.vaultNote(form.targetNotePath).then((n) => setHeadings(n.headings.map((h) => h.text))).catch(() => setHeadings([]));
  }, [form.targetNotePath]);

  // applying to the vault is refused with a plain sentence (a folder not made editable, a note that changed): shown as given
  const applyToVault = async (id: string) => {
    setRefusal(undefined);
    try {
      await api.applyMemory(id, 'canonical');
      toast('Applied to your notes', 'ok');
    } catch (e) {
      setRefusal({ id, text: (e as Error).message });
    } finally {
      await refresh();
    }
  };
  // undoing is refused with a plain sentence too (the note changed since): shown as given, beside the change
  const undo = async (id: string) => {
    setSelected(id);
    setRefusal(undefined);
    const r = await ask({ title: 'Undo this change?', message: 'The note goes back to how it was before this change, and a new note is removed. The version it has now is kept in your notes history. If the note has changed since, nothing is written.', confirmLabel: 'Undo' });
    if (!r.ok) return;
    try {
      const out = await api.undoMemory(id);
      toast(out.action === 'remove' ? 'Undone: the new note was removed' : 'Undone: the note is as it was before', 'ok');
    } catch (e) {
      setRefusal({ id, text: (e as Error).message });
    } finally {
      await refresh();
    }
  };

  return (
    <Modal
      title="Memory review queue"
      onClose={onClose}
      size="wide"
      footer={
        <>
          <span className="faint small">
            {atOnce
              ? 'Approving a proposal never runs commands mentioned in it. Your agents’ changes are made straight away to any note (Settings, Changes to your notes), and the version each replaces is kept. You can undo one below while its note is unchanged. What changed while a Trusted agent was replying is listed here too, and counted as its change only where its tool calls named the note. Applying to the scratch copy never touches your notes folder.'
              : 'Approving a proposal never runs commands mentioned in it. Applying to your notes writes the note itself, only in folders ticked in Settings > Note editing, and keeps the version it replaces. A Trusted agent in an editing role that you let change your notes changes them directly. What changed while it was replying is listed here with an Undo, and counted as its change only where its tool calls named the note. Applying to the scratch copy never touches your notes folder.'}
          </span>
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            Close
          </button>
        </>
      }
    >
      <div className="memory-grid">
        <div>
          <div className="row" style={{ marginBottom: 6 }}>
            <b className="small">Proposals ({proposals.length})</b>
            <span className="grow" />
            <button className="btn sm" onClick={() => setCreating((v) => !v)} disabled={!health?.vault.available}>
              {creating ? 'Cancel' : 'New proposal'}
            </button>
          </div>
          {creating ? (
            <div className="card pad" style={{ marginBottom: 8 }}>
              <div className="field">
                <label className="label">Target note</label>
                <select className="select" value={form.targetNotePath} onChange={(e) => setForm({ ...form, targetNotePath: e.target.value, section: '' })}>
                  <option value="">choose…</option>
                  {notes.map((n) => (
                    <option key={n.path} value={n.path}>
                      {n.path}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label className="label">Section to replace (or append)</label>
                <select className="select" value={form.section} onChange={(e) => setForm({ ...form, section: e.target.value })}>
                  <option value="">append at end</option>
                  {headings.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label className="label">Proposed text (full replacement for the section, including its heading)</label>
                <textarea className="textarea" rows={6} value={form.proposedText} onChange={(e) => setForm({ ...form, proposedText: e.target.value })} />
              </div>
              <div className="field">
                <label className="label">Reason</label>
                <input className="input" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
              </div>
              <button
                className="btn primary sm"
                disabled={!form.targetNotePath || !form.proposedText.trim() || !form.reason.trim()}
                onClick={async () => {
                  const created = await run('Proposal created', () => api.createMemory({ targetNotePath: form.targetNotePath, section: form.section || null, proposedText: form.proposedText, reason: form.reason, source: { origin: 'user', name: 'user' } }));
                  if (created) {
                    setCreating(false);
                    setSelected(created.id);
                    setForm({ targetNotePath: '', section: '', proposedText: '', reason: '' });
                  }
                }}
              >
                Create proposal
              </button>
            </div>
          ) : null}
          {proposals.length === 0 ? <div className="faint small">{atOnce ? 'No proposals. Your agents’ changes are made straight away and listed here, each with an Undo.' : 'No proposals. A proposal waits for your review. What changed while a Trusted agent was replying is listed here with an Undo.'}</div> : null}
          {proposals.length ? <ProposalKey /> : null}
          {waiting.map((x) => (
            <ProposalListRow key={x.id} p={x} selected={x.id === selected} onSelect={() => setSelected(x.id)} />
          ))}
          {applied.length ? (
            <>
              <div className="row" style={{ margin: '10px 0 6px' }}>
                <b className="small">Applied ({applied.length})</b>
                <span className="faint small">newest first</span>
              </div>
              {applied.map((x) => (
                <AppliedChangeRow key={x.id} p={x} selected={x.id === selected} onSelect={() => setSelected(x.id)} onUndo={undoable.has(x.id) ? () => void undo(x.id) : undefined} />
              ))}
            </>
          ) : null}
        </div>
        <div>
          {p ? (
            <ProposalDetail
              p={p}
              preview={preview}
              previewErr={previewErr}
              refusal={refusal?.id === p.id ? refusal.text : undefined}
              onApprove={() => void run('Approved', () => api.reviewMemory(p.id, 'approved'))}
              onReject={async () => {
                const r = await ask({ title: 'Reject proposal', message: 'The proposal is kept with status rejected.', confirmLabel: 'Reject', danger: true, input: { label: 'Reason (optional)' } });
                if (r.ok) await run('Rejected', () => api.reviewMemory(p.id, 'rejected', r.value?.trim() || undefined));
              }}
              onApplyVault={() => void applyToVault(p.id)}
              onApplyScratch={() => void run('Applied to the scratch copy', () => api.applyMemory(p.id, 'scratch'))}
              onUnapprove={() => void run('Back to proposed', () => api.reviewMemory(p.id, 'proposed'))}
              onRebase={() => {
                setRefusal(undefined);
                void run('Re-based onto current revision', () => api.rebaseMemory(p.id));
              }}
              onUndo={undoable.has(p.id) ? () => void undo(p.id) : undefined}
              exportUrl={api.memoryExportUrl(p.id)}
            />
          ) : (
            <div className="faint small">Select a proposal to review its diff.</div>
          )}
        </div>
      </div>
    </Modal>
  );
}

export function DialogHost({ modal, onClose }: { modal: ModalKind; onClose: () => void }) {
  if (!modal) return null;
  switch (modal.kind) {
    case 'new-project':
      return <ProjectDialog suggestedName={modal.suggestedName} onClose={onClose} />;
    case 'edit-project':
      return <ProjectDialog projectId={modal.projectId} onClose={onClose} />;
    case 'note':
      return <NoteDialog path={modal.path} heading={modal.heading} onClose={onClose} />;
    case 'memory':
      return <MemoryDialog onClose={onClose} />;
    case 'handoff':
      return <HandoffDialog projectId={modal.projectId} sourceKey={modal.sourceKey} targetKey={modal.targetKey} mode={modal.mode} text={modal.text} restoredDraft={modal.restoredDraft} onClose={onClose} />;
    case 'carry-on':
      return <CarryOnDialog sessionId={modal.sessionId} onClose={onClose} />;
    default:
      return null;
  }
}

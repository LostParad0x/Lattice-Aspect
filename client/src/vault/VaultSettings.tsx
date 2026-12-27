import { useEffect, useMemo, useState } from 'react';
import { FolderField } from '../setup/FolderField';
import { FolderCog, Plus, Sparkles, X } from 'lucide-react';
import type { EssentialsPart } from '@shared/vault-areas';
import { APPLIES_NEXT_START, defaultReadPreview, type VaultSetupLayouts, type VaultSetupSaveResult, type VaultSetupStatus } from '@shared/vault-setup';
import { Modal } from '../components/ui';
import { EmptyState } from '../components/EmptyState';
import { vaultSetupApi } from './api';
import '../styles/setup.css';

/**
 * Vault settings (upgrade plan 2.6, 2026-11-10): a vault, not the first owner's vault. Opened from the Memory panel's
 * header, and the first thing that panel offers when there is no vault. It says which vault is in use and how to change
 * it (an existing folder, or a starter vault made in an empty one), where projects, decisions and the timeline are, the
 * essential notes, which folders every agent may read as essentials and which are personal, a layout guessed from the
 * vault's folder names (offered with "Use this", never applied by itself), and what an agent would read by default
 * under the layout being edited, so the effect is seen before anything is saved. Changes apply from the next start.
 *
 * Every save goes through POST /api/vault/setup (page key, Origin and approval token), which checks everything before it
 * writes anything; a refusal is shown as the service said it.
 */

export interface LayoutDraft {
  projects: string;
  decisions: string;
  timeline: string;
  /** The essential notes, one per line. */
  essentials: string;
  areaEssentials: Array<{ path: string; part: EssentialsPart }>;
  areaProjects: Array<{ folder: string; suffix: string }>;
}

export const draftOf = (l: VaultSetupLayouts): LayoutDraft => ({
  projects: l.reading.projects ?? '',
  decisions: l.reading.decisions ?? '',
  timeline: l.reading.timeline ?? '',
  essentials: l.reading.essentials.join('\n'),
  areaEssentials: l.areas.essentials.map((e) => ({ path: e.path, part: e.part })),
  areaProjects: l.areas.projects.map((p) => ({ folder: p.folder, suffix: p.suffix ?? '' })),
});

/** The draft as a save carries it: blank fields are "none", blank rows are left out; a suffix keeps its leading space. */
export const layoutsOf = (d: LayoutDraft): VaultSetupLayouts => ({
  reading: {
    projects: d.projects.trim() || null,
    decisions: d.decisions.trim() || null,
    timeline: d.timeline.trim() || null,
    essentials: d.essentials.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
  },
  areas: {
    essentials: d.areaEssentials.filter((e) => e.path.trim()).map((e) => ({ path: e.path.trim(), part: e.part })),
    projects: d.areaProjects.filter((p) => p.folder.trim()).map((p) => ({ folder: p.folder.trim(), ...(p.suffix.trim() ? { suffix: p.suffix } : {}) })),
  },
});

const same = (a: VaultSetupLayouts, b: VaultSetupLayouts) => JSON.stringify(layoutsOf(draftOf(a))) === JSON.stringify(layoutsOf(draftOf(b)));

export interface VaultSettingsViewProps {
  status?: VaultSetupStatus;
  loadError?: string;
  folder: { kind: 'existing' | 'starter'; folder: string };
  onFolder?: (f: { kind: 'existing' | 'starter'; folder: string }) => void;
  draft?: LayoutDraft;
  onDraft?: (d: LayoutDraft) => void;
  busy?: boolean;
  /** The last refusal, as the service said it. */
  error?: string;
  /** The last save's answer. */
  result?: Pick<VaultSetupSaveResult, 'message' | 'warnings'>;
  onSaveFolder?: () => void;
  onSaveLayout?: () => void;
}

/** The dialog's content (tests render it directly; the Modal draws through a portal). */
export function VaultSettingsBody(p: VaultSettingsViewProps) {
  const s = p.status;
  return (
    <div className="vs-settings">
      <p className="vs-applies">{s?.applies ?? APPLIES_NEXT_START}</p>
      {p.loadError ? <p className="sy-bad" role="alert">The notes folder settings couldn’t be read: {p.loadError}</p> : null}
      {!s && !p.loadError ? <p className="faint pulse">Reading the notes folder settings…</p> : null}
      {s ? <VaultSection {...p} status={s} /> : null}
      {s?.target.exists && p.draft ? <LayoutSection {...p} status={s} draft={p.draft} /> : s ? <p className="faint small">Once your notes folder is saved, set its layout here: where projects, decisions and the timeline are, and what every agent can read.</p> : null}
      {p.error ? <p className="sy-bad su-error" role="alert">Not saved: {p.error}</p> : null}
      {p.result ? (
        <div className="su-saved" role="status">
          {p.result.message}
          {p.result.warnings.length ? <ul className="vs-notes">{p.result.warnings.map((w) => <li key={w} className="sy-warn">{w}</li>)}</ul> : null}
        </div>
      ) : null}
    </div>
  );
}

function VaultSection({ status: s, folder, onFolder, busy, onSaveFolder }: VaultSettingsViewProps & { status: VaultSetupStatus }) {
  return (
    <section className="vs-sec" aria-label="The notes folder">
      <h3>The notes folder</h3>
      {s.vault.path ? (
        <p>In use: <span className="mono">{s.vault.path}</span>{s.vault.available ? '' : ' (not readable now)'}</p>
      ) : (
        <p>No notes folder yet. It's a folder of plain Markdown notes that you, the app and your agents all read: what you decided and where each project stands. Obsidian is optional, and any editor works.</p>
      )}
      {s.vault.saved ? (
        <p className="su-saved"><b>Saved for the next start:</b> <span className="mono">{s.vault.saved}</span>{s.vault.savedExists === false ? ' (not found on this PC now)' : ''}</p>
      ) : null}
      {s.vault.overriddenBy === 'environment' ? <p className="sy-warn small">The AGENTIC_OS_VAULT setting on this PC names a notes folder and overrides this one. A folder saved here is used once that's removed.</p> : null}
      <div className="seg" role="group" aria-label="Which notes folder">
        <button aria-pressed={folder.kind === 'existing'} disabled={busy} onClick={() => onFolder?.({ ...folder, kind: 'existing' })}>Use a folder I have</button>
        <button aria-pressed={folder.kind === 'starter'} disabled={busy} onClick={() => onFolder?.({ ...folder, kind: 'starter' })}>Make a starter folder</button>
      </div>
      <FolderField label={folder.kind === 'existing' ? 'Your notes folder' : 'An empty folder for the starter notes'} value={folder.folder} disabled={busy}
        placeholder={folder.kind === 'existing' ? 'C:\\Users\\you\\Documents\\Notes' : 'C:\\Users\\you\\Documents\\My notes'} onChange={value => onFolder?.({ ...folder, folder: value })} />
      <p className="faint small">{folder.kind === 'existing' ? 'Any folder of Markdown notes works, including an Obsidian vault. The app reads it and doesn\'t rename, move or create anything in it. Set its layout below once it\'s saved.' : 'The folder must be empty (it is made if it does not exist). The app writes four short notes that explain where things go, and saves the layout that reads them.'}</p>
      <div className="sw-tour-actions">
        <button className="btn sm" disabled={busy || !folder.folder.trim()} onClick={onSaveFolder}>{folder.kind === 'existing' ? 'Save this folder' : 'Make the starter folder'}</button>
      </div>
    </section>
  );
}

const PARTS: Array<{ part: EssentialsPart; label: string }> = [{ part: 'shared', label: 'Shared' }, { part: 'personal', label: 'Personal' }];

function LayoutSection({ status: s, draft, onDraft, busy, onSaveLayout }: VaultSettingsViewProps & { status: VaultSetupStatus; draft: LayoutDraft }) {
  const set = (patch: Partial<LayoutDraft>) => onDraft?.({ ...draft, ...patch });
  const edited = layoutsOf(draft);
  const preview = defaultReadPreview(edited.areas, s.target.folders);
  const guessInUse = s.guess ? same(s.guess.layouts, edited) : false;
  const problems = [...(s.next ?? s.inForce).problems.reading, ...(s.next ?? s.inForce).problems.areas];
  const which = s.target.path && s.target.path !== s.vault.path ? 'the saved folder' : 'this folder';
  const folderField = (key: 'projects' | 'decisions' | 'timeline', label: string, placeholder: string) => (
    <label className="su-field">
      <span>{label}</span>
      <input className="input mono" list="vs-folders" placeholder={placeholder} value={draft[key]} disabled={busy} onChange={(e) => set({ [key]: e.target.value })} />
    </label>
  );
  return (
    <section className="vs-sec" aria-label="Where things are">
      <h3>Where things are in {which}</h3>
      <p className="faint small">At its top level: {s.target.folders.length ? s.target.folders.join(', ') : 'no folders yet'}{s.target.truncated ? ', and more' : ''}.</p>
      {s.guess ? (
        <div className="su-saved vs-guess">
          <Sparkles size={13} aria-hidden /> <b>Suggested from the folder names.</b> {s.guess.summary}
          <div className="sw-tour-actions">
            <button className="btn sm" disabled={busy || guessInUse} onClick={() => onDraft?.(draftOf(s.guess!.layouts))}>{guessInUse ? 'In the fields below' : 'Use this'}</button>
            <span className="faint tiny">Fills in the fields below. Nothing is saved until you click Save.</span>
          </div>
        </div>
      ) : null}
      <datalist id="vs-folders">{s.target.folders.map((f) => <option key={f} value={f} />)}</datalist>
      <div className="vs-grid">
        {folderField('projects', 'Projects folder', 'Projects')}
        {folderField('decisions', 'Decisions folder', 'Decisions')}
        {folderField('timeline', 'Timeline folder', 'Timeline')}
      </div>
      <p className="faint tiny">One note per project at the top of the projects folder, decisions with their date and reason, and one timeline note per month. Leave a field empty if your notes folder has no such folder.</p>
      <label className="su-field">
        <span>Essential notes, one per line: given to every new agent first, in this order</span>
        <textarea className="input mono" rows={3} placeholder="Start Here.md" value={draft.essentials} disabled={busy} onChange={(e) => set({ essentials: e.target.value })} />
      </label>

      <h4>What every agent may read</h4>
      <p className="faint tiny">Folders or notes every agent the app runs reads with no grant. Personal: about you. Shared: how your agents work together.</p>
      <ul className="vs-rows" aria-label="What every agent may read">
        {draft.areaEssentials.map((e, i) => (
          <li key={i}>
            <input className="input mono" aria-label="Folder or note" list="vs-folders" value={e.path} disabled={busy} onChange={(ev) => set({ areaEssentials: draft.areaEssentials.map((x, j) => (j === i ? { ...x, path: ev.target.value } : x)) })} />
            <div className="seg small" role="group" aria-label={`Part for ${e.path || 'this entry'}`}>
              {PARTS.map((o) => <button key={o.part} aria-pressed={e.part === o.part} disabled={busy} onClick={() => set({ areaEssentials: draft.areaEssentials.map((x, j) => (j === i ? { ...x, part: o.part } : x)) })}>{o.label}</button>)}
            </div>
            <button className="btn sm ghost icon" aria-label={`Remove ${e.path || 'this entry'}`} disabled={busy} onClick={() => set({ areaEssentials: draft.areaEssentials.filter((_, j) => j !== i) })}><X size={12} /></button>
          </li>
        ))}
      </ul>
      <button className="btn sm ghost" disabled={busy} onClick={() => set({ areaEssentials: [...draft.areaEssentials, { path: '', part: 'shared' }] })}><Plus size={12} /> Add a folder or note</button>

      <h4>Folders that hold project notes</h4>
      <p className="faint tiny">A project’s notes are its note in the folder and everything in its sub-folder. With an ending such as “ Decisions”, only notes named “&lt;project&gt; Decisions.md” count.</p>
      <ul className="vs-rows" aria-label="Folders that hold project notes">
        {draft.areaProjects.map((pr, i) => (
          <li key={i}>
            <input className="input mono" aria-label="Folder" list="vs-folders" value={pr.folder} disabled={busy} onChange={(ev) => set({ areaProjects: draft.areaProjects.map((x, j) => (j === i ? { ...x, folder: ev.target.value } : x)) })} />
            <input className="input mono vs-suffix" aria-label="Ending (optional)" placeholder="ending (optional)" value={pr.suffix} disabled={busy} onChange={(ev) => set({ areaProjects: draft.areaProjects.map((x, j) => (j === i ? { ...x, suffix: ev.target.value } : x)) })} />
            <button className="btn sm ghost icon" aria-label={`Remove ${pr.folder || 'this folder'}`} disabled={busy} onClick={() => set({ areaProjects: draft.areaProjects.filter((_, j) => j !== i) })}><X size={12} /></button>
          </li>
        ))}
      </ul>
      <button className="btn sm ghost" disabled={busy} onClick={() => set({ areaProjects: [...draft.areaProjects, { folder: '', suffix: '' }] })}><Plus size={12} /> Add a folder</button>

      <h4>What an agent reads by default, with this layout</h4>
      <ul className="su-summary vs-preview" aria-label="What an agent reads by default">
        <li className="ok">Every agent: {preview.everyAgent.length ? preview.everyAgent.map((e) => `${e.path} (${e.part})`).join(', ') : 'nothing'}.</li>
        <li className="ok">Its own active project only: {preview.ownProject.length ? preview.ownProject.join('; ') : 'nothing, since no folder holds project notes'}.</li>
        <li>Not without a grant you give: {preview.notByDefault.length ? preview.notByDefault.join(', ') : 'no other top-level folder'}.</li>
      </ul>

      {problems.length ? (
        <>
          <h4>Problems in the saved layout</h4>
          <ul className="vs-notes">{problems.map((x) => <li key={x} className="sy-bad">{x}</li>)}</ul>
        </>
      ) : null}
      {s.target.warnings.length ? (
        <>
          <h4>What the saved layout names that this notes folder doesn't have</h4>
          <ul className="vs-notes">{s.target.warnings.map((w) => <li key={w} className="sy-warn">{w}</li>)}</ul>
        </>
      ) : null}
      <div className="sw-tour-actions">
        <button className="btn primary sm" disabled={busy} onClick={onSaveLayout}>{busy ? 'Saving…' : 'Save the layout'}</button>
        <span className="faint tiny">Checked against your notes folder first. Nothing in it is renamed, moved or created.</span>
      </div>
    </section>
  );
}

/** What the Memory panel offers first when there is no vault to read: choosing one, or a starter one. */
export function NoVaultOffer({ onOpen }: { onOpen: () => void }) {
  return (
    <EmptyState icon={FolderCog} title="No notes folder yet" note="Your notes folder is a folder of plain Markdown notes that you, the app and your agents all read. Point the app at one you have, or let it make a starter one in an empty folder. Obsidian is optional.">
      <button className="btn primary sm" onClick={onOpen}>
        <FolderCog size={12} /> Choose a notes folder
      </button>
    </EmptyState>
  );
}

/** The dialog with its state and saves. */
export function VaultSettings({ onClose }: { onClose: () => void }) {
  const [status, setStatus] = useState<VaultSetupStatus>();
  const [loadError, setLoadError] = useState<string>();
  const [folder, setFolder] = useState<{ kind: 'existing' | 'starter'; folder: string }>({ kind: 'existing', folder: '' });
  const [draft, setDraft] = useState<LayoutDraft>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<VaultSetupSaveResult>();

  const take = (s: VaultSetupStatus) => { setStatus(s); setDraft(draftOf(s.next ?? s.inForce)); };
  useEffect(() => {
    let live = true;
    vaultSetupApi.status().then((s) => live && take(s), (e: Error) => live && setLoadError(e.message));
    return () => { live = false; };
  }, []);

  const save = async (input: Parameters<typeof vaultSetupApi.save>[0]) => {
    setBusy(true);
    setError(undefined);
    setResult(undefined);
    try {
      const r = await vaultSetupApi.save(input);
      setResult(r);
      take(r.status);
      if (input.vault) setFolder((f) => ({ ...f, folder: '' }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const edited = useMemo(() => (draft ? layoutsOf(draft) : undefined), [draft]);
  const props: VaultSettingsViewProps = {
    status, loadError, folder, onFolder: setFolder, draft, onDraft: setDraft, busy, error, result,
    onSaveFolder: () => void save({ vault: { kind: folder.kind, folder: folder.folder.trim() } }),
    onSaveLayout: () => { if (edited) void save({ reading: edited.reading, areas: edited.areas }); },
  };
  return (
    <Modal
      size="wide"
      title={<span className="vs-title"><FolderCog size={15} aria-hidden /> Notes folder settings</span>}
      onClose={() => { if (!busy) onClose(); }}
      footer={<><span className="grow" /><button className="btn ghost" disabled={busy} onClick={onClose}>Close</button></>}
    >
      <VaultSettingsBody {...props} />
    </Modal>
  );
}

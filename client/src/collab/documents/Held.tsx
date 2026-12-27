import { useState } from 'react';
import { CircleAlert, FolderSync, Unplug } from 'lucide-react';
import { CONFLICT_CHOICE_LABEL, type ConflictChoice } from '@shared/collab/documents';
import { LOCAL_CHOICE_LABEL, type LocalChoice } from '@shared/collab/bridge';
import type { DocBridgeView, DocConflictHunk, DocConflictSummary, DocDraftView, DocListEntry } from '@shared/collab/doc-live';
import { ApiError } from '../../api';
import { StateTag } from '../ProjectsView';
import { whenWords } from '../words';
import { docsApi } from './api';
import { DECIDE_STATES, bridgeStatus, docRefusalWords, draftReason, draftResolvedWords, fileStateWords, pauseWords, personOf, type PersonLabel } from './words';

/**
 * What is held for the person (package 4E): drafts (work that did not enter a document, kept for its author), the folder
 * bridge (a local folder an outside editor or IDE works in, kept in step with the project's documents) with the files it
 * holds for the person, and its conflict proposals, shown as base, shared and proposed by line range (BRIEF 7.3). Nothing
 * here is discarded without the person choosing it, and each choice says what it does.
 */

type Act = (what: string, fn: () => Promise<unknown>, done?: string) => Promise<void>;
const errorWords = (e: unknown) => (e instanceof ApiError ? docRefusalWords(e.code, e.message) : 'That did not work.');

// ---------------------------------------------------------------- drafts

export function DraftsCard({ projectId, drafts, error, docs, labels, busy, act, onRetry }: {
  projectId: string; drafts: DocDraftView[] | undefined; error: string | undefined; docs: DocListEntry[]; labels: Map<string, PersonLabel>; busy: string | null; act: Act; onRetry: () => void;
}) {
  const [text, setText] = useState<{ id: string; text: string | null; cut: boolean; error?: string } | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [said, setSaid] = useState<{ id: string; words: string } | null>(null);
  const pathOf = (docId: string) => docs.find((d) => d.docId === docId)?.path ?? 'A document you no longer see';
  return <section className="shp-card" aria-label="Drafts kept for you">
    <h4>Drafts kept for you</h4>
    {!drafts && !error ? <p className="faint tiny" role="status">Reading drafts…</p> : null}
    {error && !drafts ? <p className="shp-error" role="status">Drafts could not be read: {error} <button className="btn sm ghost" onClick={onRetry}>Read again</button></p> : null}
    {drafts && !drafts.length ? <p className="faint tiny">None. Work that cannot enter a document (refused, deleted meanwhile, access changed) is kept here for you, never dropped.</p> : null}
    {drafts?.length ? <ul className="sdoc-drafts">
      {drafts.map((d) => <li key={d.id}>
        <div className="sdoc-draft-head"><b>{pathOf(d.docId)}</b><span className="faint"> · {whenWords(d.at)} · by {personOf(labels, d.author.deviceId).name}</span></div>
        <p>{draftReason(d.reason)}{d.detail ? ` ${d.detail}` : ''}</p>
        {said?.id === d.id ? <p className="sdoc-said" role="status">{said.words}</p> : null}
        {text?.id === d.id ? (text.error ? <p className="shp-error">{text.error}</p> : text.text === null ? <p className="faint tiny">Only the change itself is kept (no readable text). Apply it again to see it in the document.</p> : <>
          <textarea className="textarea" readOnly rows={5} value={text.text} aria-label={`The draft's text for ${pathOf(d.docId)}`} />
          {text.cut ? <p className="faint tiny">Only the start is shown here.</p> : null}
        </>) : null}
        <div className="tl-row">
          {d.hasText ? <button className="btn sm ghost" onClick={() => { if (text?.id === d.id) { setText(null); return; } docsApi.draftText(projectId, d.id).then((r) => setText({ id: d.id, text: r.text, cut: r.cut }), (e: unknown) => setText({ id: d.id, text: null, cut: false, error: errorWords(e) })); }} aria-expanded={text?.id === d.id}>{text?.id === d.id ? 'Hide text' : 'Show text'}</button> : null}
          {d.choice === 'restore-or-keep-draft' ? <button className="btn sm" disabled={!!busy} onClick={() => void act('draft', () => docsApi.resolveDraft(projectId, d.id, 'restore').then((r) => setSaid({ id: d.id, words: draftResolvedWords(r) })))}>Restore the document and apply it</button> : null}
          {d.hasUpdate && d.choice !== 'restore-or-keep-draft' ? <button className="btn sm" disabled={!!busy} onClick={() => void act('draft', () => docsApi.resolveDraft(projectId, d.id, 'reapply').then((r) => setSaid({ id: d.id, words: draftResolvedWords(r) })))}>Apply it again</button> : null}
          {confirm === d.id
            ? <><span className="sdoc-confirm">Discard this draft for good?</span><button className="btn sm danger" disabled={!!busy} onClick={() => void act('draft', () => docsApi.resolveDraft(projectId, d.id, 'discard'), 'Draft discarded.').then(() => setConfirm(null))}>Discard</button><button className="btn sm ghost" onClick={() => setConfirm(null)}>Keep it</button></>
            : <button className="btn sm ghost" onClick={() => setConfirm(d.id)}>Discard…</button>}
        </div>
      </li>)}
    </ul> : null}
  </section>;
}

// ---------------------------------------------------------------- the folder bridge

export function BridgeCard({ projectId, bridge, error, localName, localAttached, busy, act, onRetry, door }: {
  projectId: string; bridge: DocBridgeView | undefined; error: string | undefined; localName: string | null; localAttached: boolean; busy: string | null; act: Act; onRetry: () => void; door: boolean;
}) {
  const [folder, setFolder] = useState('');
  const [confirmDetach, setConfirmDetach] = useState(false);
  const s = bridgeStatus(bridge?.attached ? bridge.status : null);
  const pause = pauseWords(bridge?.reason ?? null);
  const held = (bridge?.files ?? []).filter((f) => f.state !== 'in-sync');
  return <section className="shp-card" aria-label="Folder bridge">
    <h4>Folder bridge</h4>
    <p>Bridge a folder on this PC to the project’s documents, and an outside editor or IDE works on the same files: saves there reach the documents, and the documents’ changes are written there. Your own files in it that are not shared documents stay yours and are never sent.</p>
    {!bridge && !error ? <p className="faint tiny" role="status">Reading the bridge…</p> : null}
    {error && !bridge ? <p className="shp-error" role="status">The bridge could not be read: {error} <button className="btn sm ghost" onClick={onRetry}>Read again</button></p> : null}
    {bridge ? <>
      <dl className="sy-dl">
        <dt>State</dt><dd><StateTag tone={s.tone} label={s.label} /></dd>
        <dt>Folder</dt><dd>{bridge.root ? <code className="sdoc-path" title={bridge.root}>{bridge.root}</code> : bridge.attached ? 'Bridged (the folder is not known to this page)' : 'None'}</dd>
        {bridge.attached ? <><dt>Files</dt><dd>{bridge.files.length} shared, {held.length} held for you{bridge.extraLocal ? `, ${bridge.extraLocal} of your own not shared` : ''}{bridge.collisions ? `, ${bridge.collisions} names that clash on this PC` : ''}</dd></> : null}
      </dl>
      {pause ? <p className="shp-banner" role="status"><CircleAlert size={14} aria-hidden /><span className="grow">{pause}</span></p> : null}
      {door ? <p className="faint tiny">A folder is bridged only from Lattice Aspect on the PC.</p> : !bridge.attached ? (
        localAttached ? <form className="sdoc-bridge-form" onSubmit={(ev) => { ev.preventDefault(); void act('bridge', () => docsApi.attach(projectId, folder.trim() || undefined), 'Folder bridged.'); }}>
          <label className="field"><span className="label">Folder (empty: the local project’s own folder{localName ? `, “${localName}”` : ''})</span>
            <input className="input" value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="A folder inside the local project, or leave empty" maxLength={1024} />
          </label>
          <div className="tl-row"><button className="btn sm primary" type="submit" disabled={!!busy}><FolderSync size={12} aria-hidden /> {busy === 'bridge' ? 'Bridging…' : 'Bridge the folder'}</button></div>
        </form> : <p className="faint tiny">Attach this shared project to a local project first (its detail, Local project). Its folder is the one bridged.</p>
      ) : <div className="tl-row">
        {bridge.status === 'paused' ? <button className="btn sm primary" disabled={!!busy} onClick={() => void act('bridge', () => docsApi.resume(projectId, false), 'Resumed: the folder is compared again by content.')}>Resume</button> : null}
        {bridge.reason === 'root-changed' ? <button className="btn sm" disabled={!!busy} onClick={() => void act('bridge', () => docsApi.resume(projectId, true), 'The folder now at that path is the one bridged.')}>Use the folder now at this path</button> : null}
        {confirmDetach
          ? <><span className="sdoc-confirm">Stop bridging? Files in the folder stay as they are.</span><button className="btn sm" disabled={!!busy} onClick={() => void act('bridge', () => docsApi.detach(projectId), 'The folder is no longer bridged. Its files were left as they are.').then(() => setConfirmDetach(false))}><Unplug size={12} aria-hidden /> Stop bridging</button><button className="btn sm ghost" onClick={() => setConfirmDetach(false)}>Keep it</button></>
          : <button className="btn sm ghost" onClick={() => setConfirmDetach(true)}>Stop bridging…</button>}
      </div>}
      {held.length ? <>
        <h5 className="sdoc-sub">Held for you · {held.length}</h5>
        <ul className="sdoc-held">
          {held.map((f) => <li key={f.path}>
            <code className="sdoc-path">{f.path}</code>
            <p>{fileStateWords(f.state)}{f.detail ? ` (${f.detail})` : ''}</p>
            {DECIDE_STATES.has(f.state) && !door ? <div className="tl-row">
              {(Object.keys(LOCAL_CHOICE_LABEL) as LocalChoice[]).map((c) => <button key={c} className={`btn sm${c === 'keep-mine-as-proposal' ? '' : ' ghost'}`} disabled={!!busy} onClick={() => void act('bridge', () => docsApi.resolveFile(projectId, f.path, c), 'Done.')}>{LOCAL_CHOICE_LABEL[c]}</button>)}
            </div> : null}
          </li>)}
        </ul>
      </> : null}
    </> : null}
  </section>;
}

// ---------------------------------------------------------------- conflict proposals

const ORIGIN_WORDS = (c: DocConflictSummary, labels: Map<string, PersonLabel>) => (c.origin.kind === 'tool'
  ? `an outside save${c.origin.tool ? ` (${c.origin.tool})` : ''}${c.origin.deviceId ? ` on ${personOf(labels, c.origin.deviceId).name}’s device` : ''}`
  : c.origin.kind === 'agent' ? `agent ${c.origin.agent ?? ''}${c.origin.deviceId ? ` of ${personOf(labels, c.origin.deviceId).name}` : ''}` : c.origin.deviceId ? personOf(labels, c.origin.deviceId).name : 'someone');
const STATUS_WORDS: Record<DocConflictSummary['status'], string> = { open: 'Needs a decision', resolved: 'Resolved', withdrawn: 'Withdrawn', drafted: 'Kept as a draft' };
const CHOICE_ABOUT: Record<ConflictChoice, string> = {
  'take-current': 'The document keeps its text. The proposal is closed, and its text stays with it.',
  'take-proposed': 'The proposed lines replace the shared ones, as your change.',
  'keep-both': 'Both versions of each clashing part go in, marked, for someone to tidy.',
  'save-draft': 'Nothing changes in the document. The proposed text is kept as your draft.',
  withdraw: 'The proposal is withdrawn. Nothing changes.',
};

export function ConflictsCard({ projectId, conflicts, error, labels, busy, act, onRetry, door }: {
  projectId: string; conflicts: DocConflictSummary[] | undefined; error: string | undefined; labels: Map<string, PersonLabel>; busy: string | null; act: Act; onRetry: () => void; door: boolean;
}) {
  const [open, setOpen] = useState<{ id: string; hunks: DocConflictHunk[]; more: number } | { id: string; error: string } | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);
  const list = (conflicts ?? []).filter((c) => showDone || c.status === 'open');
  const done = (conflicts ?? []).filter((c) => c.status !== 'open').length;
  const openOne = (id: string) => {
    if (open?.id === id) { setOpen(null); return; }
    docsApi.conflict(projectId, id).then((r) => setOpen({ id, hunks: r.hunks, more: r.moreHunks }), (e: unknown) => setOpen({ id, error: errorWords(e) }));
  };
  return <section className="shp-card" aria-label="Conflicts from the folder">
    <h4>Conflicts from the folder</h4>
    {!conflicts && !error ? <p className="faint tiny" role="status">Reading conflicts…</p> : null}
    {error && !conflicts ? <p className="shp-error" role="status">Conflicts could not be read: {error} <button className="btn sm ghost" onClick={onRetry}>Read again</button></p> : null}
    {conflicts && !list.length ? <p className="faint tiny">None open. When an outside save overlaps changes made in the document meanwhile, nothing is merged by guesswork: the base, the shared text and the save are all kept here for a decision.</p> : null}
    {said ? <p className="sdoc-said" role="status">{said}</p> : null}
    {list.length ? <ul className="sdoc-conflicts">
      {list.map((c) => <li key={c.id}>
        <div className="sdoc-draft-head"><code className="sdoc-path">{c.path}</code><span className="grow" /><StateTag tone={c.status === 'open' ? 'warn' : 'idle'} label={STATUS_WORDS[c.status]} /></div>
        <p>From {ORIGIN_WORDS(c, labels)}, {whenWords(c.at)}: {c.ranges} {c.ranges === 1 ? 'place clashes' : 'places clash'}{c.reason === 'revision-moved' ? ' (the document moved on while it was saved)' : ''}.{c.taskId ? ` Linked task ${c.taskId}.` : ''}</p>
        <div className="tl-row"><button className="btn sm ghost" onClick={() => openOne(c.id)} aria-expanded={open?.id === c.id}>{open?.id === c.id ? 'Hide the versions' : 'Show base, shared and proposed'}</button></div>
        {open?.id === c.id ? ('error' in open ? <p className="shp-error">{open.error}</p> : <>
          {open.hunks.map((h, i) => <div key={i} className="sdoc-hunk" role="group" aria-label={`Clash ${i + 1} of ${open.hunks.length + open.more}`}>
            {(['base', 'current', 'proposed'] as const).map((side) => <div key={side} className={`sdoc-hunk-side ${side}`}>
              <p className="sdoc-hunk-label">{side === 'base' ? 'Base (before both)' : side === 'current' ? 'Shared (the document now)' : 'Proposed (the save)'} · lines {h[side].from + 1}–{Math.max(h[side].from + 1, h[side].to)}</p>
              <pre>{h[side].text || '(nothing)'}{h[side].cut ? '\n…' : ''}</pre>
            </div>)}
          </div>)}
          {open.more ? <p className="faint tiny">{open.more} more {open.more === 1 ? 'clash' : 'clashes'} not shown. Every one is kept in full.</p> : null}
          {c.status === 'open' && !door ? <>
            <div className="tl-row sdoc-choices">
              {(Object.keys(CONFLICT_CHOICE_LABEL) as ConflictChoice[]).map((ch) => <button key={ch} className={`btn sm${ch === 'keep-both' ? ' primary' : ' ghost'}`} disabled={!!busy} title={CHOICE_ABOUT[ch]} onClick={() => void act('conflict', () => docsApi.resolveConflict(projectId, c.id, ch).then((r) => setSaid(r.status === 'conflict' ? 'The document moved in the same lines again. A new proposal holding all three is listed. This one stays open.' : r.status === 'refused' ? `It could not be applied (${r.code ?? 'refused'}). The proposal stays open.` : r.status === 'kept' ? 'Kept as your draft (Drafts).' : 'Done. The three versions stay with the resolved proposal.')))}>{CONFLICT_CHOICE_LABEL[ch]}</button>)}
            </div>
            <ul className="sdoc-choice-about">{(Object.keys(CHOICE_ABOUT) as ConflictChoice[]).map((ch) => <li key={ch}><b>{CONFLICT_CHOICE_LABEL[ch]}:</b> {CHOICE_ABOUT[ch]}</li>)}</ul>
          </> : null}
        </>) : null}
      </li>)}
    </ul> : null}
    {done ? <button className="btn sm ghost" onClick={() => setShowDone(!showDone)} aria-expanded={showDone}>{showDone ? 'Hide' : 'Show'} decided ({done})</button> : null}
  </section>;
}

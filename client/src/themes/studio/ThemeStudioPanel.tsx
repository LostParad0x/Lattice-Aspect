import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Copy, Download, Eye, EyeOff, MoreHorizontal, Redo2, Star, Undo2, Upload } from 'lucide-react';
import { compileTheme, parseThemeFile, resolveTheme, themeFindings, usesOf, THEME_FILE_EXT, THEME_FILE_MAX_BYTES, type ThemeAppearance, type ThemeFile, type ThemeRecord } from '@shared/themes';
import type { PanelProps } from '../../panels/types';
import { ApiError } from '../../api';
import { useApp } from '../../store';
import { useWorkspaces } from '../../workspaces/store';
import { useHostWorkspaceId } from '../../workspaces/host';
import { openMenuAt, type MenuEntry } from '../../workspaces/Menu';
import { Modal } from '../../components/ui';
import { themesApi, type ScopeInput } from '../api';
import { applySaved, clearScope, downloadTheme } from '../actions';
import { themeHosts, useThemes } from '../runtime';
import { hideStrip, showStrip } from '../previewStrip';
import { bindingOf, clientLabel, currentRef, maskedBy, refLabel, scopeKey, scopeLabel, sourceLabel, themeOf } from '../scope';
import { draftFromKept, endGesture, isDirty, keepDraft, newDraft, readKeptDraft, redo, setValue, undo, type Draft, type KeptDraft } from './draft';
import { Editor } from './Editor';
import { Preview } from './Preview';
import './studio.css';

/**
 * Theme Studio (2026-11-20): the editor and switcher for the app's look. Three things are kept apart here and never
 * confused: a saved theme revision (the library), where saved revisions are applied (assignments, by scope) and the draft
 * being edited (this panel's own, local, unapplied). Opening the studio, choosing a theme in its library or editing a
 * control changes only the draft. "Preview in this window" lays the draft over this window alone until it is left. Only
 * Save & apply, Save copy and the library's Apply write anything, each as one request the service can refuse.
 *
 * Nothing here starts a service, an agent or a timer of its own, and a theme changes appearance only: no layout, task,
 * permission or message is touched.
 */
const localStore = (): Storage | null => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};
const fromRecord = (t: ThemeRecord, revision = t.current): Draft => newDraft({ ref: { themeId: t.id, revision }, rev: t.rev, name: t.name, description: t.description ?? '', builtin: t.origin === 'builtin', appearance: t.revisions[revision]!.appearance });
type SaveState = { state: 'idle' | 'saving' | 'saved' | 'applied' | 'failed'; note?: string };

function Swatches({ appearance }: { appearance: ThemeAppearance }) {
  const v = useMemo(() => resolveTheme(appearance).values, [appearance]);
  return (
    <span className="ts-swatches" aria-hidden="true">
      <i style={{ background: String(v['surface.stage']) }} /><i style={{ background: String(v['surface.panel']) }} /><i style={{ background: String(v['accent.base']) }} /><i style={{ background: String(v['text.primary']) }} />
    </span>
  );
}

export default function ThemeStudioPanel(_props: PanelProps) {
  const root = useRef<HTMLDivElement>(null);
  const owner = useRef({}).current;
  const payload = useThemes((s) => s.payload);
  const status = useThemes((s) => s.status);
  const problem = useThemes((s) => s.problem);
  const reduce = useThemes((s) => s.reduce === 'on' || s.systemReduce);
  useThemes((s) => s.tick);
  const wsId = useHostWorkspaceId();
  // a store selector must return a stable value (zustand 5 re-renders on every new one): the list, not a function of it
  const workspaces = useWorkspaces((s) => s.workspaces);
  const wsName = useCallback((id: string) => workspaces.find((w) => w.id === id)?.name, [workspaces]);
  const toast = useApp((s) => s.toast);
  const ask = useApp((s) => s.ask);

  const [draft, setDraft] = useState<Draft | null>(null);
  const [target, setTarget] = useState<ScopeInput | null>(null);
  const [cols, setCols] = useState(3);
  const [tab, setTab] = useState<'library' | 'edit' | 'preview'>('edit');
  const [previewing, setPreviewing] = useState(false);
  const [save, setSave] = useState<SaveState>({ state: 'idle' });
  const [kept, setKept] = useState<KeptDraft | null>(() => readKeptDraft(localStore()));
  const [keeping, setKeeping] = useState(true);
  const [importing, setImporting] = useState<{ file: ThemeFile; text: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [doc, setDoc] = useState<Document | null>(null);

  // the document this panel is in: a panel moved to another window previews there, and its old window's preview ends
  // (checked after every render on purpose: Dockview moves a panel's element between windows without React knowing)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    const now = root.current?.ownerDocument ?? null;
    if (now !== doc) setDoc(now);
  });
  const host = themeHosts.of(doc);
  const scope: ScopeInput = target ?? (wsId ? { scope: 'workspace', workspaceId: wsId } : { scope: 'app' });
  const where = { profile: payload?.profile, workspaceName: wsName };

  // the first draft: the saved theme this window resolves to, loaded for editing; no assignment changes
  useEffect(() => {
    if (draft || !payload || !host) return;
    const ref = host.view.resolved.ref;
    const t = themeOf(payload, ref.themeId) ?? themeOf(payload, 'signal')!;
    setDraft(fromRecord(t, t.revisions[ref.revision] ? ref.revision : t.current));
  }, [draft, payload, host]);

  // how wide the panel is decides three regions, two, or tabs
  useEffect(() => {
    const el = root.current;
    const RO = el?.ownerDocument.defaultView?.ResizeObserver;
    if (!el || !RO) return;
    const ro = new RO((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      setCols(w >= 1160 ? 3 : w >= 720 ? 2 : 1);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [doc]);

  // unsaved edits are kept locally a moment after they stop, for after a crash or a closed panel; never applied from there
  // (while the banner still offers an earlier kept draft, an unchanged draft here does not erase it)
  useEffect(() => {
    if (!draft || (kept && !isDirty(draft))) return;
    const t = window.setTimeout(() => setKeeping(keepDraft(localStore(), draft, scope)), 600);
    return () => window.clearTimeout(t);
  }, [draft, kept, scopeKey(scope)]); // eslint-disable-line react-hooks/exhaustive-deps

  const change = useCallback((fn: (d: Draft) => Draft) => {
    setDraft((d) => (d ? fn(d) : d));
    setSave((s) => (s.state === 'idle' || s.state === 'saving' ? s : { state: 'idle' }));
  }, []);
  const closeGesture = useCallback(() => setDraft((d) => (d ? endGesture(d) : d)), []);

  const latest = useRef({ saveAndApply: () => undefined as void | Promise<void>, stop: () => undefined as void });

  // the live preview: this window only, for as long as it is on and this panel is in that window
  useEffect(() => {
    if (!previewing || !draft || !host || !doc) return;
    host.setPreview(draft.appearance, owner);
  }, [previewing, draft?.appearance, host, doc, owner]); // eslint-disable-line react-hooks/exhaustive-deps
  // the preview's lifetime: it ends when the button, the strip, Escape or a command ends it, or the panel goes. The draft's
  // name is not part of this: typing in the name field once ended the preview while the strip still said it was on
  useEffect(() => {
    if (!previewing || !host || !doc) return;
    // another studio took the preview over, or a command ended it: this panel's button follows
    const off = host.subscribe((view) => { if (!view.previewing || host.previewOwner !== owner) setPreviewing(false); });
    return () => {
      off();
      hideStrip(doc);
      host.clearPreview(owner);
    };
  }, [previewing, host, doc, owner]);
  // the strip, drawn again when the draft is renamed (the preview itself is untouched)
  useEffect(() => {
    if (!previewing || !host || !doc) return;
    showStrip(doc, {
      text: `Previewing “${draft?.name ?? 'a theme'}” in this window only`,
      actions: [{ label: 'Exit preview', run: () => latest.current.stop() }, { label: 'Save & apply', primary: true, run: () => void latest.current.saveAndApply() }],
      onEscape: () => latest.current.stop(),
    });
  }, [previewing, host, doc, draft?.name]);

  const startPreview = async () => {
    if (!host || !draft) return;
    if (host.previewOwner && host.previewOwner !== owner) {
      const r = await ask({ title: 'Preview this draft instead?', message: 'Another Theme Studio is previewing its draft in this window. Its preview ends, and this draft is shown here.', confirmLabel: 'Preview this one', doc: doc ?? undefined });
      if (!r.ok) return;
      host.clearPreview();
    }
    setPreviewing(true);
  };

  const load = async (next: Draft) => {
    if (draft && isDirty(draft)) {
      const r = await ask({ title: 'Leave these unsaved changes?', message: `“${draft.name}” has changes that are not saved. Opening another theme in the editor drops them.`, confirmLabel: 'Drop the changes', danger: true, doc: doc ?? undefined });
      if (!r.ok) return;
    }
    setDraft(next);
    setSave({ state: 'idle' });
    if (cols === 1) setTab('edit');
  };

  const failing = useMemo(() => (draft ? themeFindings(draft.appearance, { reduceTransparency: reduce }).filter((f) => !f.pass).length : 0), [draft?.appearance, reduce]); // eslint-disable-line react-hooks/exhaustive-deps
  const offline = status === 'offline' || !payload;
  const readOnly = !!payload?.readOnly;
  const dirty = !!draft && isDirty(draft);
  const custom = !!draft && !draft.base.builtin && !!draft.base.ref;

  /** A save the service refused because the theme changed elsewhere: read theirs, keep mine as a copy, or lay mine over theirs to look at. */
  const conflict = async (d: Draft): Promise<void> => {
    await useThemes.getState().load();
    const theirs = themeOf(useThemes.getState().payload, d.base.ref!.themeId);
    const r = await ask({
      title: 'This theme was changed somewhere else', doc: doc ?? undefined,
      message: theirs ? `“${theirs.name}” was saved from another window after you opened it. Nothing of theirs was overwritten.` : 'The theme was removed in another window. Your changes are still here.',
      choices: [...(theirs ? [{ id: 'merge', label: 'Put my changes over theirs', primary: true }, { id: 'theirs', label: 'Open theirs, drop mine' }] : []), { id: 'copy', label: 'Save mine as a copy' }],
    });
    if (!r.ok) return setSave({ state: 'failed', note: 'Not saved: the theme changed elsewhere.' });
    if (r.choice === 'theirs' && theirs) { setDraft(fromRecord(theirs)); return setSave({ state: 'idle' }); }
    if (r.choice === 'merge' && theirs) {
      // their saved version becomes the base, and only what this draft changed is laid over it: a fresh draft to look at, not saved
      let merged = fromRecord(theirs);
      const mine = resolveTheme(d.appearance).values, was = resolveTheme(d.base.appearance).values;
      for (const key of Object.keys(d.appearance.values)) if (mine[key] !== was[key]) merged = setValue(merged, key, d.appearance.values[key]!);
      merged = { ...merged, name: d.name, description: d.description, undo: [], redo: [] };
      setDraft(merged);
      return setSave({ state: 'idle', note: 'Your changes are over their version. Look, then save.' });
    }
    await saveCopy(d);
  };

  // a refusal says why in the service's words (a bare "Validation failed" told the owner nothing)
  const describeFailure = (e: unknown): string => (e instanceof ApiError && e.status !== 0 ? `Not saved: ${e.message}${e.issues?.length ? ` (${e.issues.slice(0, 3).join('; ')})` : ''}. Your draft is kept here.` : 'Lattice Aspect couldn\'t be reached. Your draft is kept here, but it wasn\'t saved.');

  const saveCopy = async (d = draft): Promise<void> => {
    if (!d) return;
    const r = await ask({ title: 'Save as a new theme', input: { label: 'Name', initial: d.base.builtin ? d.name : `${d.name} copy`, required: true }, confirmLabel: 'Save copy', doc: doc ?? undefined });
    if (!r.ok || !r.value?.trim()) return;
    setSave({ state: 'saving' });
    try {
      const out = await themesApi.create({ name: r.value.trim(), description: d.description || undefined, appearance: d.appearance, base: d.base.ref });
      useThemes.getState().setPayload(out.state);
      setDraft(fromRecord(out.theme));
      setSave({ state: 'saved', note: `Saved “${out.theme.name}”. It is not applied anywhere yet.` });
    } catch (e) {
      setSave({ state: 'failed', note: describeFailure(e) });
    }
  };

  const saveAndApply = async (): Promise<void> => {
    const d = draft;
    const st = useThemes.getState();
    if (!d || !st.payload) return setSave({ state: 'failed', note: 'The service has not answered, so nothing can be saved. Your draft is kept here.' });
    if (failing) {
      const r = await ask({ title: 'Apply with readability warnings?', message: `${failing} text or control ${failing === 1 ? 'pair is' : 'pairs are'} hard to read in this theme. It's saved and applied as you made it, without changes.`, confirmLabel: 'Apply with readability warnings', doc: doc ?? undefined });
      if (!r.ok) return;
    }
    const cur = bindingOf(st.payload.assignments, scope, st.payload.profile);
    setSave({ state: 'saving' });
    try {
      const out = await themesApi.saveAndApply({
        ...(custom ? { themeId: d.base.ref!.themeId, baseRev: d.base.rev } : { base: d.base.ref }),
        name: d.name.trim() || 'Untitled theme', description: d.description || undefined, appearance: d.appearance, scope, assignmentsRev: st.payload.assignments.rev,
        ...(cur?.mode === 'system' ? { follow: { side: d.appearance.kind } } : {}),
      });
      st.setPayload(out.state);
      setDraft(fromRecord(out.theme));
      setPreviewing(false);
      const hidden = host ? maskedBy(scope, host.view.resolved) : null;
      setSave({ state: 'applied', note: hidden ? `Saved for ${scopeLabel(scope, where)}. This window still shows ${sourceLabel(hidden, st.payload.profile)}, which comes first.` : `Saved and applied to ${scopeLabel(scope, where)}.` });
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        // the theme itself changed (the answer carries its current record), as opposed to the assignments
        if (custom && (e.payload as { current?: { revisions?: unknown } } | undefined)?.current?.revisions) return conflict(d);
        await st.load();
        return setSave({ state: 'failed', note: 'Not saved: the theme choices changed in another window. They\'ve been loaded again, so click Save & apply once more.' });
      }
      setSave({ state: 'failed', note: describeFailure(e) });
    }
  };
  latest.current = { saveAndApply, stop: () => setPreviewing(false) };

  const discard = () => {
    if (!draft) return;
    setPreviewing(false);
    const t = draft.base.ref ? themeOf(payload, draft.base.ref.themeId) : undefined;
    setDraft(t && t.revisions[draft.base.ref!.revision] ? fromRecord(t, draft.base.ref!.revision) : newDraft(draft.base));
    setSave({ state: 'idle' });
  };

  const remove = async (t: ThemeRecord) => {
    const uses = payload ? usesOf(payload.assignments, t.id) : [];
    const places = uses.map((u) => (u.scope === 'client' ? clientLabel(u.profile) : scopeLabel(u as ScopeInput, where))).join(', ');
    const r = await ask({
      title: `Delete “${t.name}”?`, danger: true, doc: doc ?? undefined,
      message: uses.length ? `It is applied to: ${places}. Choose what those show instead. The theme and every saved version of it are deleted.` : 'The theme and every saved version of it are deleted. You can\'t undo this here, so export it first to keep a copy.',
      ...(uses.length ? { choices: [{ id: 'inherit', label: 'Delete, and let them follow the next choice', danger: true }, { id: 'signal', label: 'Delete, and show Signal there', danger: true }] } : { confirmLabel: 'Delete' }),
    });
    if (!r.ok) return;
    try {
      const out = await themesApi.remove(t.id, uses.length ? (r.choice === 'signal' ? { themeId: 'signal', revision: themeOf(payload, 'signal')!.current } : 'inherit') : undefined);
      useThemes.getState().setPayload(out.state);
      if (draft?.base.ref?.themeId === t.id) setDraft(fromRecord(themeOf(out.state, 'signal')!));
      toast(`Deleted “${t.name}”.`, 'ok');
    } catch (e) {
      toast(describeFailure(e), 'warn');
    }
  };

  const rename = async (t: ThemeRecord) => {
    const r = await ask({ title: 'Rename theme', input: { label: 'Name', initial: t.name, required: true }, confirmLabel: 'Rename', doc: doc ?? undefined });
    if (!r.ok || !r.value?.trim() || r.value.trim() === t.name) return;
    try {
      const out = await themesApi.patch(t.id, { baseRev: t.rev, name: r.value.trim() });
      useThemes.getState().setPayload(out.state);
      if (draft?.base.ref?.themeId === t.id && !isDirty(draft)) setDraft(fromRecord(out.theme));
    } catch (e) {
      toast(e instanceof ApiError && e.status === 409 ? 'That theme was changed in another window. It was not renamed.' : describeFailure(e), 'warn');
      if (e instanceof ApiError && e.status === 409) void useThemes.getState().load();
    }
  };

  const favorite = async (t: ThemeRecord) => {
    try {
      useThemes.getState().setPayload((await themesApi.patch(t.id, { baseRev: t.rev, favorite: !t.favorite })).state);
    } catch (e) {
      toast(describeFailure(e), 'warn');
    }
  };

  const apply = async (t: ThemeRecord) => {
    const out = await applySaved(scope, currentRef(t));
    if (!out.ok) return toast(out.error, 'warn');
    const hidden = host ? maskedBy(scope, host.view.resolved) : null;
    toast(hidden ? `“${t.name}” is saved for ${scopeLabel(scope, where)}. This window still shows ${sourceLabel(hidden, payload?.profile)}.` : `“${t.name}” applied to ${scopeLabel(scope, where)}.`, 'ok');
  };

  const pickFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > THEME_FILE_MAX_BYTES) return toast(`A theme file is at most ${THEME_FILE_MAX_BYTES / 1024} KB. Nothing was imported.`, 'warn');
    const text = await file.text();
    const parsed = parseThemeFile(text);
    if (!parsed.ok) return void ask({ title: 'This file could not be imported', message: 'Nothing was added.', details: { summary: 'What is wrong with it', text: parsed.errors.join('\n') }, confirmLabel: 'Close', doc: doc ?? undefined });
    setImporting({ file: parsed.value, text });
  };
  const doImport = async (andApply: boolean) => {
    if (!importing) return;
    try {
      const out = await themesApi.importFile(importing.text);
      useThemes.getState().setPayload(out.state);
      setImporting(null);
      if (andApply) await apply(out.theme);
      else toast(`Added “${out.theme.name}”. It is not applied anywhere yet.`, 'ok');
    } catch (e) {
      toast(describeFailure(e), 'warn');
    }
  };

  const menuFor = (el: HTMLElement, t: ThemeRecord) => {
    const entries: MenuEntry[] = [
      { id: 'apply', label: `Apply to ${scopeLabel(scope, where)}`, disabled: readOnly || offline, onSelect: () => void apply(t) },
      { id: 'dup', label: 'Duplicate…', icon: <Copy size={13} />, disabled: readOnly || offline, onSelect: () => void saveCopy(fromRecord(t)) },
      { id: 'export', label: 'Export…', icon: <Download size={13} />, disabled: offline, onSelect: () => void downloadTheme(el.ownerDocument, t.id, t.current).then((o) => { if (!o.ok) toast(o.error, 'warn'); }) },
      ...(t.origin === 'custom' ? ['separator' as const, { id: 'rename', label: 'Rename…', disabled: readOnly || offline, onSelect: () => void rename(t) }, { id: 'delete', label: 'Delete…', danger: true, disabled: readOnly || offline, onSelect: () => void remove(t) }] : []),
    ];
    openMenuAt(el, entries, `${t.name} theme`);
  };

  if (!draft) {
    return (
      <div className="ts ts-wait" ref={root}>
        {offline && status !== 'loading'
          ? <>Themes could not be read: {problem ?? 'the service did not answer'}. The window keeps the look it last had. <button type="button" className="btn sm" onClick={() => void useThemes.getState().load()}>Try again</button></>
          : 'Reading your themes…'}
      </div>
    );
  }

  const themes = payload?.themes ?? [];
  const list = (origin: 'builtin' | 'custom') => themes.filter((t) => t.origin === origin).sort((a, b) => Number(!!b.favorite) - Number(!!a.favorite));
  const usedHere = (t: ThemeRecord) => (payload ? usesOf(payload.assignments, t.id).map((u) => (u.scope === 'client' ? (u.profile === payload.profile ? clientLabel(u.profile) : 'another device') : u.scope === 'workspace' ? (u.workspaceId === wsId ? 'this workspace' : 'a workspace') : 'default')) : []);
  const row = (t: ThemeRecord) => {
    const open = draft.base.ref?.themeId === t.id;
    const uses = [...new Set(usedHere(t))];
    return (
      <li key={t.id} className={`ts-theme${open ? ' open' : ''}`}>
        <button type="button" className="ts-theme-pick" aria-current={open} title={`Open “${t.name}” in the editor without applying it`} onClick={() => void load(fromRecord(t))}>
          <Swatches appearance={t.revisions[t.current]!.appearance} />
          <span className="ts-theme-name">{t.name}</span>
          <span className="ts-theme-meta">{[t.revisions[t.current]!.appearance.kind === 'light' ? 'Light' : null, ...uses].filter(Boolean).join(' · ')}</span>
        </button>
        <button type="button" className={`sw-icon-btn ts-star${t.favorite ? ' on' : ''}`} aria-pressed={!!t.favorite} disabled={readOnly || offline} title={t.favorite ? 'Remove from favourites' : 'Add to favourites'} aria-label={`Favourite ${t.name}`} onClick={() => void favorite(t)}><Star size={13} /></button>
        <button type="button" className="sw-icon-btn" title="More" aria-label={`More for ${t.name}`} onClick={(e) => menuFor(e.currentTarget, t)}><MoreHorizontal size={14} /></button>
      </li>
    );
  };

  const library = (
    <aside className="ts-library" aria-label="Themes">
      <h4 className="ts-h">Built-in</h4>
      <ul className="ts-themes">{list('builtin').map(row)}</ul>
      <h4 className="ts-h">Yours</h4>
      {list('custom').length ? <ul className="ts-themes">{list('custom').map(row)}</ul> : <p className="ts-note">Themes you save appear here. Change any theme and click Save copy.</p>}
      <div className="ts-library-foot">
        <button type="button" className="btn sm ghost" disabled={readOnly || offline} onClick={() => fileInput.current?.click()}><Upload size={13} /> Import…</button>
        <input ref={fileInput} type="file" hidden accept={`${THEME_FILE_EXT},application/json,.json`} onChange={(e) => { void pickFile(e.target.files?.[0]); e.target.value = ''; }} />
      </div>
    </aside>
  );
  const editor = <Editor draft={draft} change={change} endGesture={closeGesture} reduced={reduce} />;
  const preview = <Preview draft={draft} reduced={reduce} />;

  const scopes: ScopeInput[] = [...(wsId ? [{ scope: 'workspace', workspaceId: wsId } as ScopeInput] : []), { scope: 'app' }, { scope: 'client' }];
  const resolved = host?.view.resolved;
  const hidden = resolved ? maskedBy(scope, resolved) : null;
  const shownNow = resolved ? refLabel(payload, resolved.ref) : null;
  const stateText = save.state === 'saving' ? 'Saving…' : dirty ? 'Unsaved changes' : custom ? `Saved, version ${draft.base.rev ?? 1}` : draft.base.builtin ? 'Built-in, unchanged' : 'Not saved yet';

  return (
    <div className="ts" ref={root} data-cols={cols}>
      <header className="ts-head">
        <input className="ts-name" aria-label="Theme name" maxLength={80} value={draft.name} onChange={(e) => change((d) => ({ ...d, name: e.target.value }))} />
        <span className={`ts-tag${custom ? ' set' : ''}`}>{custom ? 'Custom' : draft.base.builtin ? 'Built-in' : 'Draft'}</span>
        <span className={`ts-state${dirty ? ' dirty' : ''}`} role="status">{stateText}</span>
        <span className="ts-spacer" />
        <button type="button" className="sw-icon-btn" disabled={!draft.undo.length} title="Undo" aria-label="Undo" onClick={() => change(undo)}><Undo2 size={14} /></button>
        <button type="button" className="sw-icon-btn" disabled={!draft.redo.length} title="Redo" aria-label="Redo" onClick={() => change(redo)}><Redo2 size={14} /></button>
      </header>

      {kept && (
        <div className="ts-banner" role="status">
          <span>Unsaved changes to “{kept.name}”{kept.at ? ` from ${new Date(kept.at).toLocaleString()}` : ''} were kept. They are not applied anywhere.</span>
          <button type="button" className="btn sm" onClick={() => { setDraft(draftFromKept(kept)); if (kept.target) setTarget(kept.target); setKept(null); }}>Continue editing</button>
          <button type="button" className="btn sm ghost" onClick={() => { keepDraft(localStore(), null); setKept(null); }}>Discard them</button>
        </div>
      )}
      {(offline || readOnly || !keeping || resolved?.source === 'client' && scope.scope !== 'client') && (
        <div className="ts-banner quiet" role="status">
          {offline && <span>Lattice Aspect isn't answering. You can keep editing, and saving waits until it's back.</span>}
          {readOnly && <span>Themes were saved by a newer version of Lattice Aspect, so this one can show them but can't change them.</span>}
          {!keeping && <span>This browser is not keeping unsaved changes, so closing the panel loses them.</span>}
        </div>
      )}

      {cols === 1 && (
        <div className="seg small ts-tabs" role="tablist" aria-label="Theme Studio">
          {(['library', 'edit', 'preview'] as const).map((t) => <button key={t} type="button" role="tab" aria-selected={tab === t} aria-pressed={tab === t} onClick={() => setTab(t)}>{t === 'library' ? 'Library' : t === 'edit' ? 'Edit' : 'Preview'}</button>)}
        </div>
      )}
      {cols === 2 && (
        <div className="seg small ts-tabs" role="tablist" aria-label="Library or editor">
          {(['library', 'edit'] as const).map((t) => <button key={t} type="button" role="tab" aria-selected={(tab === 'library') === (t === 'library')} aria-pressed={(tab === 'library') === (t === 'library')} onClick={() => setTab(t)}>{t === 'library' ? 'Library' : 'Edit'}</button>)}
        </div>
      )}

      <div className="ts-body">
        {cols === 3 && <>{library}<div className="ts-col">{editor}</div><div className="ts-col ts-col-preview">{preview}</div></>}
        {cols === 2 && <><div className="ts-col">{tab === 'library' ? library : editor}</div><div className="ts-col ts-col-preview">{preview}</div></>}
        {cols === 1 && <div className="ts-col">{tab === 'library' ? library : tab === 'edit' ? editor : preview}</div>}
      </div>

      <footer className="ts-foot">
        <label className="ts-target">
          <span>Apply to</span>
          <select aria-label="Where Save & apply puts this theme" value={scopeKey(scope)} onChange={(e) => setTarget(scopes.find((s) => scopeKey(s) === e.target.value) ?? null)}>
            {scopes.map((s) => <option key={scopeKey(s)} value={scopeKey(s)}>{scopeLabel(s, where)}</option>)}
          </select>
        </label>
        <span className="ts-foot-note" role="status">
          {save.note ?? (hidden
            ? <>This window shows {sourceLabel(hidden, payload?.profile)}, which comes before {scopeLabel(scope, where)}. <button type="button" className="ts-link" onClick={() => void clearScope(hidden === 'client' ? { scope: 'client' } : { scope: 'workspace', workspaceId: wsId! }).then((o) => { if (!o.ok) toast(o.error, 'warn'); })}>Clear that choice</button></>
            : shownNow && (resolved?.source === 'builtin'
              ? <>This window shows Signal: nothing is chosen for it yet.</>
              : <>This window shows “{shownNow.name}”{shownNow.older ? ' (an earlier saved version)' : ''} from {resolved ? sourceLabel(resolved.source, payload?.profile) : ''}.</>))}
        </span>
        <span className="ts-actions">
          <button type="button" className="btn sm ghost" aria-pressed={previewing} title="Shows this draft on this window only, until you leave it, without saving it" onClick={() => (previewing ? setPreviewing(false) : void startPreview())}>{previewing ? <EyeOff size={13} /> : <Eye size={13} />} {previewing ? 'Exit preview' : 'Preview in this window'}</button>
          <button type="button" className="btn sm ghost" disabled={!dirty} onClick={discard}>Discard changes</button>
          <button type="button" className="btn sm" disabled={offline || readOnly || save.state === 'saving'} title="Saves this draft as a new theme without applying it" onClick={() => void saveCopy()}>Save copy</button>
          <button type="button" className="btn sm primary" disabled={offline || readOnly || save.state === 'saving'} onClick={() => void saveAndApply()}>{failing ? 'Apply with readability warnings' : 'Save & apply'}</button>
        </span>
      </footer>

      {importing && (
        <Modal title="Import a theme" size="narrow" onClose={() => setImporting(null)} footer={<>
          <button type="button" className="btn ghost" onClick={() => setImporting(null)}>Cancel</button>
          <button type="button" className="btn" onClick={() => void doImport(true)}>Add &amp; apply to {scopeLabel(scope, where)}</button>
          <button type="button" className="btn primary" onClick={() => void doImport(false)}>Add theme</button>
        </>}>
          <ImportSummary file={importing.file} reduced={reduce} existing={themes.some((t) => t.name === importing.file.name)} />
        </Modal>
      )}
    </div>
  );
}

function ImportSummary({ file, reduced, existing }: { file: ThemeFile; reduced: boolean; existing: boolean }) {
  const failing = useMemo(() => themeFindings(file.theme, { reduceTransparency: reduced }).filter((f) => !f.pass), [file, reduced]);
  const vars = useMemo(() => compileTheme(file.theme, { reduceTransparency: reduced }).vars, [file, reduced]);
  return (
    <div className="ts-import">
      <p><b>{file.name}</b>{file.author ? ` by ${file.author}` : ''} · {file.theme.kind === 'light' ? 'Light' : 'Dark'} · {Object.keys(file.theme.values).length} settings of its own</p>
      {file.description && <p className="ts-note">{file.description}</p>}
      <div className="ts-import-preview th-scope" style={vars as React.CSSProperties}>
        <div className="ts-import-card"><b>Heading</b><span>Body text on a panel</span><span className="ts-import-muted">Muted text</span><span className="btn sm primary">Primary</span></div>
      </div>
      <p className="ts-note">{failing.length ? `${failing.length} text or control ${failing.length === 1 ? 'pair is' : 'pairs are'} hard to read in it. You can fix them in the editor after adding it.` : 'Its text and controls are readable.'}</p>
      <p className="ts-note">{existing ? 'A theme with this name is already in your library: this one is added beside it, and nothing is replaced. ' : ''}The name and author come from the file and aren't checked. Adding a theme doesn't apply it.</p>
    </div>
  );
}

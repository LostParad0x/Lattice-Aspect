import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowUp, Check, ChevronRight, Download, FileCode, FileText, Folder, FolderOpen,
  FolderPlus, HardDrive, Monitor, X,
} from 'lucide-react';
import { pickerNameProblem, type PickerKind, type PickerListing, type PickerPlace } from '@shared/setup-picker';
import { request } from '../api';
import { approved } from './api';
import { useGlide } from '../ui/glide';
import { desktop } from '../workspaces/desktop';

export interface BrowsePathProps {
  onPick: (path: string) => void;
  kind?: PickerKind;
  disabled?: boolean;
  label?: string;
  initialPath?: string;
  onNewFolder?: (parent: string, name: string) => Promise<void>;
  onEditing?: (editing: boolean) => void;
}

const samePath = (a?: string, b?: string) => !!a && !!b && a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();

function placeIcon(place: PickerPlace) {
  if (place.group === 'drive') return <HardDrive size={14} aria-hidden />;
  if (place.group === 'quick') {
    const lower = place.label.toLowerCase();
    if (lower === 'downloads') return <Download size={14} aria-hidden />;
    if (lower === 'desktop') return <Monitor size={14} aria-hidden />;
    return <FileText size={14} aria-hidden />;
  }
  return <Folder size={14} aria-hidden />;
}

function joinChild(parent: string, name: string): string {
  const sep = parent.includes('\\') ? '\\' : '/';
  return parent.endsWith(sep) ? parent + name : parent + sep + name;
}

function isOutsideDialog(dialog: HTMLDialogElement, clientX: number, clientY: number): boolean {
  const r = dialog.getBoundingClientRect();
  return clientX < r.left || clientX > r.right || clientY < r.top || clientY > r.bottom;
}

export function BrowsePath({ onPick, kind = 'folder', disabled, label = 'Browse', initialPath, onNewFolder, onEditing }: BrowsePathProps) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<{ path?: string; initial?: string } | undefined>();
  const [showSystem, setShowSystem] = useState(false);
  const [listing, setListing] = useState<PickerListing>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);

  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // one gliding highlight that rests on the keyboard's row (UI package 3, as the palette's does)
  useGlide(listRef, { rows: '.fb-row', active: '.highlighted', className: 'g-browse', enabled: open });
  const crumbsRef = useRef<HTMLElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);
  const pointerStartedOutside = useRef(false);
  const savingRef = useRef(false);
  const namingRef = useRef(false);
  const lockNamingRef = useRef(false);
  savingRef.current = saving;
  namingRef.current = naming;
  lockNamingRef.current = !!onNewFolder;

  const nativeChoose = kind === 'folder' ? desktop.bridge?.files?.chooseFolder : undefined;

  const finishClose = useCallback(() => {
    setOpen(false);
    setTarget(undefined);
    setListing(undefined);
    setLoading(false);
    setError('');
    setNotice('');
    setActiveIndex(-1);
    setNaming(false);
    setName('');
    setShowSystem(false);
    onEditing?.(false);
    triggerRef.current?.focus();
  }, [onEditing]);

  const requestClose = useCallback(() => {
    if (savingRef.current) return;
    const dialog = dialogRef.current;
    if (dialog && dialog.open) dialog.close();
    else finishClose();
  }, [finishClose]);

  // Open/close the native <dialog> in the top layer with showModal() and closedby="any".
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      dialog.setAttribute('closedby', 'any');
      if (!dialog.open && typeof dialog.showModal === 'function') dialog.showModal();
      const onClose = () => {
        dialog.returnValue = '';
        finishClose();
      };
      const onCancel = (e: Event) => {
        if (savingRef.current) { e.preventDefault(); return; }
        if (namingRef.current && !lockNamingRef.current) {
          e.preventDefault();
          setNaming(false);
          setName('');
          setError('');
          listRef.current?.focus();
        }
      };
      // Stop Escape before it reaches window so an underlying Modal does not close alongside this dialog.
      const onNativeKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') e.stopPropagation();
      };
      // Progressive light-dismiss fallback for browsers that do not yet implement closedby="any".
      const needsFallback = typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype);
      const onPointerDown = (e: PointerEvent) => {
        pointerStartedOutside.current = e.target === dialog && isOutsideDialog(dialog, e.clientX, e.clientY);
      };
      const onPointerUp = (e: PointerEvent) => {
        if (pointerStartedOutside.current && e.target === dialog && isOutsideDialog(dialog, e.clientX, e.clientY) && !savingRef.current) {
          dialog.close();
        }
        pointerStartedOutside.current = false;
      };
      dialog.addEventListener('close', onClose);
      dialog.addEventListener('cancel', onCancel);
      dialog.addEventListener('keydown', onNativeKeyDown);
      if (needsFallback) {
        dialog.addEventListener('pointerdown', onPointerDown);
        dialog.addEventListener('pointerup', onPointerUp);
      }
      return () => {
        dialog.removeEventListener('close', onClose);
        dialog.removeEventListener('cancel', onCancel);
        dialog.removeEventListener('keydown', onNativeKeyDown);
        if (needsFallback) {
          dialog.removeEventListener('pointerdown', onPointerDown);
          dialog.removeEventListener('pointerup', onPointerUp);
        }
      };
    }
  }, [open, finishClose]);

  // Fetch the directory listing whenever target, kind, or showSystem changes.
  useEffect(() => {
    if (!open || !target) return;
    let alive = true;
    setLoading(true);
    setError('');
    const query = new URLSearchParams({ kind });
    if (target.path !== undefined) query.set('path', target.path);
    else query.set('initial', target.initial ?? '');
    if (showSystem && kind === 'folder') query.set('showSystem', '1');
    void request<PickerListing>('GET', '/api/setup/picker?' + query)
      .then(res => {
        if (!alive) return;
        setListing(res);
        setActiveIndex(res.entries.length ? 0 : -1);
      })
      .catch(e => {
        if (!alive) return;
        setError((e as Error).message);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, [open, target, kind, showSystem]);

  useEffect(() => {
    if (naming) nameInputRef.current?.focus();
  }, [naming]);

  // Keep the latest breadcrumb visible and restore focus to the listbox if a clicked row unmounted.
  useEffect(() => {
    if (!open || !listing) return;
    if (crumbsRef.current) crumbsRef.current.scrollLeft = crumbsRef.current.scrollWidth;
    if (!naming && dialogRef.current && !dialogRef.current.contains(document.activeElement)) {
      listRef.current?.focus({ preventScroll: true });
    }
  }, [open, listing, naming]);

  // Keep the keyboard-highlighted row visible in the scroll container.
  useEffect(() => {
    if (activeIndex < 0 || !listRef.current) return;
    const row = listRef.current.querySelector<HTMLElement>(`[data-fb-idx="${activeIndex}"]`);
    row?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  function openDialog(startNaming: boolean) {
    setError('');
    setNotice('');
    setNaming(startNaming);
    setName('');
    setShowSystem(false);
    setTarget({ initial: initialPath ?? '' });
    setOpen(true);
    onEditing?.(true);
  }

  function navigateTo(nextPath: string, keepNotice = false) {
    setError('');
    if (!keepNotice) setNotice('');
    if (!onNewFolder) { setNaming(false); setName(''); }
    setTarget({ path: nextPath });
  }

  function goUp() {
    if (loading || saving || listing?.parent === undefined) return;
    navigateTo(listing.parent);
  }

  function activateEntry(entry: PickerListing['entries'][number]) {
    if (entry.file) {
      onPick(entry.path);
      requestClose();
    } else {
      listRef.current?.focus({ preventScroll: true });
      navigateTo(entry.path);
    }
  }

  function confirmCurrent() {
    if (!listing?.current || loading || saving) return;
    onPick(listing.current);
    requestClose();
  }

  async function openWindowsPicker() {
    if (!nativeChoose || saving) return;
    setError('');
    try {
      const r = await nativeChoose();
      if ('path' in r) {
        onPick(r.path);
        requestClose();
      } else if ('reason' in r) {
        setError(r.reason);
      }
    } catch {
      setError('The Windows picker could not open.');
    }
  }

  async function createFolder() {
    if (!listing?.current || pickerNameProblem(name) || submitting.current) return;
    submitting.current = true;
    setSaving(true);
    setError('');
    setNotice('');
    const createdName = name;
    try {
      if (onNewFolder) {
        await onNewFolder(listing.current, createdName);
        requestClose();
      } else {
        const folder = await approved<{ path: string }>('/api/setup/picker/folder', { parent: listing.current, name: createdName });
        setNaming(false);
        setName('');
        setListing(prev => prev ? {
          ...prev,
          current: folder.path,
          parent: prev.current,
          entries: [],
          limited: undefined,
          hiddenSystem: undefined,
          breadcrumbs: [...(prev.breadcrumbs ?? []), { label: createdName, path: folder.path }],
        } : prev);
        setNotice(`Created “${createdName}” and selected it. Click Use this folder to confirm.`);
        navigateTo(folder.path, true);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  }

  function onDialogKeyDown(e: React.KeyboardEvent<HTMLDialogElement>) {
    const tag = (e.target as HTMLElement | null)?.tagName;
    const inTextField = tag === 'INPUT' || tag === 'TEXTAREA';
    if (e.key === 'Escape') {
      // Fallback for environments where native dialog cancel does not fire on Escape (e.g. jsdom).
      e.stopPropagation();
      if (saving) { e.preventDefault(); return; }
      if (naming && !onNewFolder) {
        e.preventDefault();
        setNaming(false);
        setName('');
        setError('');
        listRef.current?.focus();
      }
      return;
    }
    if (inTextField) return;
    if (e.key === 'Backspace') {
      if (listing?.parent !== undefined && !loading && !saving) {
        e.preventDefault();
        goUp();
      }
      return;
    }
    const entries = listing?.entries ?? [];
    if (!entries.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      listRef.current?.focus();
      setActiveIndex(i => (i < 0 ? 0 : Math.min(entries.length - 1, i + 1)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      listRef.current?.focus();
      setActiveIndex(i => (i <= 0 ? 0 : i - 1));
    } else if (e.key === 'Home') {
      e.preventDefault();
      listRef.current?.focus();
      setActiveIndex(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      listRef.current?.focus();
      setActiveIndex(entries.length - 1);
    } else if (e.key === 'Enter' && e.target === listRef.current) {
      const picked = entries[activeIndex];
      if (picked) {
        e.preventDefault();
        activateEntry(picked);
      }
    }
  }

  const groupedPlaces = useMemo(() => {
    const places = listing?.places ?? [];
    return {
      projects: places.filter(p => p.group === 'project'),
      quick: places.filter(p => p.group === 'quick'),
      drives: places.filter(p => p.group === 'drive'),
    };
  }, [listing?.places]);

  const hasRail = groupedPlaces.projects.length > 0 || groupedPlaces.quick.length > 0 || groupedPlaces.drives.length > 0;
  const problem = pickerNameProblem(name);
  const heading = kind === 'git' ? 'Choose git.exe' : onNewFolder && naming ? 'Choose where to create the new folder' : 'Choose a folder';
  const selectedPath = listing?.current ?? '';
  const crumbs = listing?.breadcrumbs ?? [];
  const entries = listing?.entries ?? [];

  return <span className="fb-trigger">
    <button
      ref={triggerRef}
      type="button"
      className="btn sm"
      disabled={disabled || saving}
      aria-haspopup="dialog"
      onClick={() => openDialog(false)}
    >
      <FolderOpen size={13} aria-hidden /> {label}
    </button>
    {onNewFolder && !open && (
      <button type="button" className="btn sm" disabled={disabled} onClick={() => openDialog(true)}>
        <FolderPlus size={13} aria-hidden /> New folder here
      </button>
    )}
    <dialog
      ref={dialogRef}
      className="fb-dialog"
      aria-labelledby={titleId}
      onKeyDown={onDialogKeyDown}
    >
      {open ? <>
        <header className="fb-head">
          <FolderOpen size={16} className="fb-head-icon" aria-hidden />
          <h1 id={titleId} className="fb-title">{heading}</h1>
          <div className="fb-head-actions">
            {nativeChoose && (
              <button type="button" className="btn sm ghost" disabled={saving} onClick={() => void openWindowsPicker()}>
                Windows picker…
              </button>
            )}
            <button type="button" className="btn ghost icon" aria-label="Close" disabled={saving} onClick={requestClose}>
              <X size={15} aria-hidden />
            </button>
          </div>
        </header>

        <div className="fb-toolbar">
          <button
            type="button"
            className="btn sm ghost"
            disabled={listing?.parent === undefined || loading || saving}
            title="Up one level (Backspace)"
            onClick={goUp}
          >
            <ArrowUp size={13} aria-hidden /> Up
          </button>

          <nav ref={crumbsRef} className="fb-crumbs" aria-label="Current path">
            {crumbs.length ? crumbs.map((crumb, idx) => (
              <span key={crumb.path} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                {idx > 0 && <ChevronRight size={12} className="fb-crumb-sep" aria-hidden />}
                <button
                  type="button"
                  className="fb-crumb"
                  aria-current={idx === crumbs.length - 1 ? 'location' : undefined}
                  disabled={loading || saving}
                  onClick={() => navigateTo(crumb.path)}
                >
                  {crumb.label}
                </button>
              </span>
            )) : (
              <span className="fb-crumb-empty">{loading ? 'Opening folders…' : 'Starting places'}</span>
            )}
          </nav>

          {kind === 'folder' && listing?.current && !naming && (
            <button
              type="button"
              className="btn sm"
              disabled={loading || saving}
              onClick={() => { setError(''); setNaming(true); }}
            >
              <FolderPlus size={13} aria-hidden /> New folder
            </button>
          )}
        </div>

        <div className={`fb-body${hasRail ? '' : ' no-rail'}`}>
          {hasRail && (
            <aside className="fb-rail" aria-label="Starting places">
              {groupedPlaces.projects.length > 0 && (
                <div className="fb-rail-group">
                  <div className="fb-rail-head">{kind === 'git' ? 'Git folders' : 'Projects'}</div>
                  {groupedPlaces.projects.map(place => (
                    <button
                      key={place.path}
                      type="button"
                      className={`fb-place${samePath(place.path, listing?.current) ? ' active' : ''}`}
                      title={place.path}
                      disabled={saving}
                      onClick={() => navigateTo(place.path)}
                    >
                      {placeIcon(place)}
                      <span className="fb-place-label">{place.label}</span>
                    </button>
                  ))}
                </div>
              )}
              {groupedPlaces.quick.length > 0 && (
                <div className="fb-rail-group">
                  <div className="fb-rail-head">Places</div>
                  {groupedPlaces.quick.map(place => (
                    <button
                      key={place.path}
                      type="button"
                      className={`fb-place${samePath(place.path, listing?.current) ? ' active' : ''}`}
                      title={place.path}
                      disabled={saving}
                      onClick={() => navigateTo(place.path)}
                    >
                      {placeIcon(place)}
                      <span className="fb-place-label">{place.label}</span>
                    </button>
                  ))}
                </div>
              )}
              {groupedPlaces.drives.length > 0 && (
                <div className="fb-rail-group">
                  <div className="fb-rail-head">Local drives</div>
                  {groupedPlaces.drives.map(place => (
                    <button
                      key={place.path}
                      type="button"
                      className={`fb-place${samePath(place.path, listing?.current) ? ' active' : ''}`}
                      title={place.path}
                      disabled={saving}
                      onClick={() => navigateTo(place.path)}
                    >
                      {placeIcon(place)}
                      <span className="fb-place-label">{place.label}</span>
                    </button>
                  ))}
                </div>
              )}
            </aside>
          )}

          <div className="fb-main">
            {kind === 'folder' && listing?.current && naming && (
              <div className="fb-new-bar">
                <label className="fb-new-label" htmlFor={`${titleId}-new-folder`}>
                  {onNewFolder ? 'New folder name (created when you approve)' : 'New folder name'}
                </label>
                <div className="fb-new-row">
                  <input
                    id={`${titleId}-new-folder`}
                    ref={nameInputRef}
                    className="input"
                    maxLength={255}
                    placeholder="my-project"
                    value={name}
                    disabled={saving}
                    onChange={e => setName(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        if (!problem && !saving) void createFolder();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn primary sm"
                    disabled={!!problem || saving}
                    onClick={() => void createFolder()}
                  >
                    {saving ? 'Creating…' : onNewFolder ? 'Review new folder' : 'Create'}
                  </button>
                  {!onNewFolder && (
                    <button
                      type="button"
                      className="btn ghost sm"
                      disabled={saving}
                      onClick={() => { setNaming(false); setName(''); setError(''); }}
                    >
                      Cancel
                    </button>
                  )}
                </div>
                {name && (
                  <p className={`fb-new-hint${problem ? ' err' : ' mono'}`} aria-live="polite">
                    {problem || joinChild(listing.current, name)}
                  </p>
                )}
              </div>
            )}

            {error && <div className="fb-banner err" role="alert">{error}</div>}
            {notice && !error && <div className="fb-banner ok" role="status"><Check size={14} aria-hidden /> {notice}</div>}

            <div
              ref={listRef}
              className="fb-list"
              role="listbox"
              aria-label={kind === 'git' ? 'Folders and git.exe' : 'Subfolders'}
              aria-activedescendant={activeIndex >= 0 && entries[activeIndex] ? `${titleId}-opt-${activeIndex}` : undefined}
              tabIndex={0}
              autoFocus
            >
              {loading && !entries.length ? (
                <div className="fb-empty">Loading folders…</div>
              ) : entries.length ? entries.map((entry, idx) => (
                <button
                  key={entry.path}
                  id={`${titleId}-opt-${idx}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={idx === activeIndex}
                  data-fb-idx={idx}
                  className={`fb-row${idx === activeIndex ? ' highlighted' : ''}`}
                  disabled={saving}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => activateEntry(entry)}
                >
                  {entry.file ? <FileCode size={15} className="fb-row-icon" aria-hidden /> : <Folder size={15} className="fb-row-icon" aria-hidden />}
                  <span className="fb-row-name">{entry.name}</span>
                  {!entry.file && <ChevronRight size={14} className="fb-row-chev" aria-hidden />}
                </button>
              )) : !error ? (
                <div className="fb-empty">
                  <span>{kind === 'git' ? 'No git.exe found in this folder.' : 'No subfolders here.'}</span>
                  {kind === 'folder' && listing?.current && <span>You can use this folder or create a new one.</span>}
                </div>
              ) : null}
            </div>

            {(listing?.limited || (kind === 'folder' && (listing?.hiddenSystem || showSystem))) && (
              <div className="fb-list-meta">
                <span>{listing?.limited ? 'Showing the first 200 folders.' : ''}</span>
                {kind === 'folder' && (listing?.hiddenSystem || showSystem) && (
                  <label className="fb-sys-toggle">
                    <input
                      type="checkbox"
                      checked={showSystem}
                      disabled={loading || saving}
                      onChange={e => setShowSystem(e.target.checked)}
                    />
                    <span>Show system folders{!showSystem && listing?.hiddenSystem ? ` (${listing.hiddenSystem} hidden)` : ''}</span>
                  </label>
                )}
              </div>
            )}
          </div>
        </div>

        <footer className="fb-foot">
          <div className="fb-selected">
            <span className="fb-selected-label">{kind === 'git' ? 'Current folder' : 'Selected folder'}</span>
            <code className="fb-selected-path" title={selectedPath}>{selectedPath || (loading ? 'Loading…' : 'None')}</code>
          </div>
          <div className="fb-actions">
            <button type="button" className="btn ghost" disabled={saving} onClick={requestClose}>Cancel</button>
            {kind === 'folder' && !(onNewFolder && naming) && (
              <button
                type="button"
                className="btn primary"
                disabled={!listing?.current || loading || saving}
                onClick={confirmCurrent}
              >
                Use this folder
              </button>
            )}
          </div>
        </footer>
      </> : null}
    </dialog>
  </span>;
}

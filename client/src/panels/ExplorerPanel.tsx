import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, ChevronDown, ChevronRight, ChevronsDownUp, Copy, Eye, EyeOff, File, FileCode2, FileJson2, FilePlus2, FileText, Film, Folder, FolderOpen, FolderPlus, Image as ImageIcon, Lock, Music, PencilLine, RefreshCw, Search, SquareTerminal, Trash2, X } from 'lucide-react';
import type { PanelProps } from './types';
import { canCreateIn, wsApi, type DirEntry, type FileRoot } from '../workspaces/api';
import { outsideEntries, useLauncherApps } from '../workspaces/openOutside';
import { dock } from '../workspaces/dock';
import { openMenu, openMenuAt, type MenuEntry } from '../workspaces/Menu';
import { useApp } from '../store';
import { baseName, fileKind, openerFor, parentOf } from './fileKinds';
import { copyText, fmtBytes } from './util';

/**
 * The Explorer: project folders (writable) and the vault (read-only), as a lazily loaded tree. Folders the service
 * refuses (Agentic OS data, git internals, credential-like files, links out of the folder) stay visible but closed,
 * with the reason. Opening a file opens a view of it; nothing here runs, moves or deletes anything.
 */

interface DirState {
  entries?: DirEntry[];
  truncated?: boolean;
  loading?: boolean;
  error?: string;
}
interface Row {
  path: string;
  depth: number;
  entry: DirEntry;
}

const REFRESH_MS = 10_000;

export default function ExplorerPanel({ params, setParams, context, visible, panelId }: PanelProps) {
  const toast = useApp((s) => s.toast);
  const apps = useLauncherApps();
  const ask = useApp((s) => s.ask);
  const [roots, setRoots] = useState<FileRoot[]>();
  const [rootsError, setRootsError] = useState<string>();
  const [dirs, setDirs] = useState<Record<string, DirState>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['']));
  const [selected, setSelected] = useState<string>();
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<{ results: Array<{ path: string; name: string }>; truncated: boolean; loading?: boolean; error?: string }>();
  const showHidden = params.showHidden === true;
  const treeRef = useRef<HTMLDivElement>(null);
  const rootEl = useRef<HTMLDivElement>(null);

  const loadRoots = useCallback(() => {
    void wsApi
      .roots()
      .then((r) => {
        setRoots(r.roots);
        setRootsError(undefined);
      })
      .catch((err) => setRootsError((err as Error).message));
  }, []);
  useEffect(loadRoots, [loadRoots]);

  // the root: the panel's own choice, else the project it follows or is pinned to, else the first folder
  const paramRoot = typeof params.root === 'string' ? params.root : undefined;
  const followedRoot = context.projectId ? `project:${context.projectId}` : undefined;
  const rootId = paramRoot ?? (followedRoot && roots?.some((r) => r.id === followedRoot) ? followedRoot : roots?.[0]?.id);
  const root = roots?.find((r) => r.id === rootId);

  // following the workspace: when its project changes, the panel's own root choice gives way
  const lastFollowed = useRef(context.projectId);
  useEffect(() => {
    if (context.mode === 'follow' && lastFollowed.current !== context.projectId && paramRoot) setParams({ root: undefined, path: undefined });
    lastFollowed.current = context.projectId;
  }, [context.mode, context.projectId, paramRoot, setParams]);

  const load = useCallback(
    async (dir: string, quiet = false) => {
      if (!rootId) return;
      if (!quiet) setDirs((d) => ({ ...d, [dir]: { ...d[dir], loading: true, error: undefined } }));
      try {
        const r = await wsApi.list(rootId, dir);
        setDirs((d) => ({ ...d, [dir]: { entries: r.entries, truncated: r.truncated } }));
      } catch (err) {
        setDirs((d) => ({ ...d, [dir]: { ...d[dir], loading: false, error: (err as Error).message } }));
      }
    },
    [rootId],
  );

  // a new root starts from its top, with nothing open
  useEffect(() => {
    setDirs({});
    setExpanded(new Set(['']));
    setSelected(undefined);
    setFound(undefined);
    if (rootId) void load('');
  }, [rootId, load]);

  // "Show in Explorer": the folders down to the path open, and the path is selected
  const reveal = typeof params.path === 'string' ? params.path : undefined;
  useEffect(() => {
    if (!rootId || reveal === undefined) return;
    const segs = reveal.split('/').filter(Boolean);
    const chain = [''];
    for (let i = 0; i < segs.length; i++) chain.push(segs.slice(0, i + 1).join('/'));
    void (async () => {
      const opened = new Set(expandedRef.current);
      // every ancestor opens; the last segment opens too when it is a folder (it is listed below)
      for (const dir of chain.slice(0, -1)) {
        opened.add(dir);
        if (!dirsRef.current[dir]?.entries) await load(dir);
      }
      const last = chain[chain.length - 1]!;
      const parentEntries = dirsRef.current[parentOf(last)]?.entries;
      const isDir = last === '' || parentEntries?.find((e) => e.name === baseName(last))?.kind === 'dir';
      if (isDir) {
        opened.add(last);
        if (!dirsRef.current[last]?.entries) await load(last);
      }
      setExpanded(opened);
      if (last) {
        setSelected(last);
        requestAnimationFrame(() => treeRef.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(last)}"]`)?.scrollIntoView({ block: 'nearest' }));
      }
    })();
    // only when asked to reveal a path
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootId, reveal]);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const dirsRef = useRef(dirs);
  dirsRef.current = dirs;

  // open folders are listed again while the panel is shown (agents and other programs change files)
  useEffect(() => {
    if (!visible || !rootId) return;
    const t = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      for (const dir of [...expandedRef.current].slice(0, 30)) if (dirsRef.current[dir]?.entries) void load(dir, true);
    }, REFRESH_MS);
    return () => window.clearInterval(t);
  }, [visible, rootId, load]);

  // find across the folder (by name), as the query is typed
  useEffect(() => {
    const q = query.trim();
    if (!q || !rootId) {
      setFound(undefined);
      return;
    }
    setFound((f) => ({ results: f?.results ?? [], truncated: false, loading: true }));
    const t = window.setTimeout(() => {
      void wsApi
        .find(rootId, '', q)
        .then((r) => setFound({ results: r.results, truncated: r.truncated }))
        .catch((err) => setFound({ results: [], truncated: false, error: (err as Error).message }));
    }, 220);
    return () => window.clearTimeout(t);
  }, [query, rootId]);

  const rows = useMemo(() => {
    const out: Row[] = [];
    const walk = (dir: string, depth: number) => {
      const st = dirs[dir];
      if (!st?.entries) return;
      for (const e of st.entries) {
        if (e.hidden && !showHidden) continue;
        const p = dir ? `${dir}/${e.name}` : e.name;
        out.push({ path: p, depth, entry: e });
        if (e.kind === 'dir' && !e.blocked && expanded.has(p)) walk(p, depth + 1);
      }
    };
    walk('', 0);
    return out;
  }, [dirs, expanded, showHidden]);

  const toggle = (p: string) => {
    setExpanded((cur) => {
      const next = new Set(cur);
      if (next.has(p)) next.delete(p);
      else {
        next.add(p);
        if (!dirs[p]?.entries) void load(p);
      }
      return next;
    });
  };

  const openFile = (p: string, side = false) => {
    if (!rootId) return;
    const type = openerFor(p);
    if (!side) return void dock.open(type, { root: rootId, path: p }, { from: panelId });
    // a second view of the file, split beside the one already showing it (or beside this panel)
    const ws = dock.workspaceOf(panelId);
    const showing = ws ? Object.values(ws.panels).find((r) => r.type === type && r.params.root === rootId && typeof r.params.path === 'string' && r.params.path.toLowerCase() === p.toLowerCase()) : undefined;
    dock.open(type, { root: rootId, path: p }, { another: true, position: { referencePanel: showing?.id ?? panelId, direction: 'right' } });
  };

  const activate = (r: Row, side = false) => {
    setSelected(r.path);
    if (r.entry.blocked) return toast(`${r.entry.name}: ${r.entry.blocked}. It is not opened here.`, 'warn');
    if (r.entry.kind === 'dir') toggle(r.path);
    else if (r.entry.kind === 'file') openFile(r.path, side);
  };

  const newFile = async (dir: string, folder = false) => {
    if (!rootId || !canCreateIn(root, dir)) return;
    const r = await ask({ title: folder ? 'New folder' : 'New file', message: `In ${root?.label ?? 'this folder'}${dir ? ` / ${dir}` : ''}.`, input: { label: 'Name', placeholder: folder ? 'notes' : 'notes.md', required: true }, confirmLabel: 'Create', doc: rootEl.current?.ownerDocument });
    if (!r.ok || !r.value) return;
    const typed = r.value.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    // a vault note named without an extension becomes a .md note (2026-10-22)
    const name = !folder && root?.kind === 'vault' && !/\.[^./]+$/.test(typed) ? `${typed}.md` : typed;
    const target = dir ? `${dir}/${name}` : name;
    try {
      if (folder) {
        const m = await wsApi.mkdir(rootId, target);
        await load(parentOf(m.path));
        setExpanded((c) => new Set([...c, parentOf(m.path), m.path]));
        await load(m.path);
        setSelected(m.path);
      } else {
        const w = await wsApi.write({ root: rootId, path: target, text: '', encoding: 'utf-8', eol: 'crlf', baseVersion: null, makeParents: true });
        await load(parentOf(w.path));
        setSelected(w.path);
        // a new file is empty text, whatever its name (an empty .pdf or .stl has nothing for Media to show)
        dock.open('editor', { root: rootId, path: w.path }, { from: panelId });
      }
    } catch (err) {
      toast((err as Error).message, 'danger');
    }
  };

  // File operations (2026-10-30, the approved "Explorer file-ops" piece): rename or move inside this folder, and recycle to
  // Agentic OS's own recycle folder (never a permanent delete). Each asks first; the service checks every path again.
  const renameRow = async (r: Row) => {
    if (!rootId) return;
    const a = await ask({ title: `Rename ${r.entry.kind === 'dir' ? 'folder' : 'file'}`, message: `${r.path}. A path with "/" moves it inside ${root?.label ?? 'this folder'}.`, input: { label: 'New name or path', placeholder: r.entry.name, required: true }, confirmLabel: 'Rename', doc: rootEl.current?.ownerDocument });
    if (!a.ok || !a.value) return;
    const typed = a.value.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const to = typed.includes('/') ? typed : parentOf(r.path) ? `${parentOf(r.path)}/${typed}` : typed;
    try { const m = await wsApi.rename(rootId, r.path, to); await load(parentOf(r.path)); if (parentOf(m.path) !== parentOf(r.path)) await load(parentOf(m.path)); setSelected(m.path); toast(`Renamed to ${m.path}.`, 'ok'); }
    catch (err) { toast((err as Error).message, 'danger'); }
  };
  const recycleRow = async (r: Row) => {
    if (!rootId) return;
    const a = await ask({ title: `Recycle ${r.entry.name}?`, message: `${r.path}${r.entry.kind === 'dir' ? ' and everything in it' : ''} moves to Lattice Aspect's recycle folder, where it can be put back. Nothing is deleted.`, confirmLabel: 'Recycle', danger: true, doc: rootEl.current?.ownerDocument });
    if (!a.ok) return;
    try { const m = await wsApi.recycle(rootId, r.path); await load(parentOf(r.path)); toast(`Moved to ${m.recycledTo}.`, 'ok'); }
    catch (err) { toast((err as Error).message, 'danger'); }
  };

  const rowMenu = (r: Row | undefined, at: { x: number; y: number }, doc: Document) => {
    if (!rootId) return;
    const dir = r ? (r.entry.kind === 'dir' ? r.path : parentOf(r.path)) : '';
    const full = (p: string) => (root ? `${root.path}${p ? `\\${p.replace(/\//g, '\\')}` : ''}` : p);
    const entries: MenuEntry[] = [];
    if (r && r.entry.kind === 'file' && !r.entry.blocked) {
      entries.push({ id: 'open', label: openerFor(r.path) === 'media' ? 'Open in Media' : 'Open in the Editor', icon: openerFor(r.path) === 'media' ? <ImageIcon size={13} /> : <FileText size={13} />, onSelect: () => openFile(r.path) });
      entries.push({ id: 'side', label: 'Open to the side', onSelect: () => openFile(r.path, true) });
      if (openerFor(r.path) === 'media') entries.push({ id: 'as-text', label: 'Open as text', onSelect: () => dock.open('editor', { root: rootId, path: r.path }, { from: panelId }) });
      entries.push('separator');
    }
    // outside Agentic OS (2026-10-22, the desktop app only): the file, the folder, or with no row the root's own folder
    const outside = r?.entry.blocked ? [] : outsideEntries(rootId, r ? r.path : '', r && r.entry.kind === 'file' ? 'file' : 'dir', apps, toast);
    if (outside.length) entries.push(...outside, 'separator');
    if (canCreateIn(root, dir) && (!r || !r.entry.blocked)) {
      entries.push({ id: 'new', label: 'New file here…', icon: <FilePlus2 size={13} />, onSelect: () => void newFile(dir) });
      entries.push({ id: 'new-folder', label: 'New folder here…', icon: <FolderPlus size={13} />, onSelect: () => void newFile(dir, true) });
      if (root?.kind === 'project') entries.push({ id: 'term', label: 'New terminal here…', icon: <SquareTerminal size={13} />, hint: 'you start it', onSelect: () => dock.open('terminal', { root: rootId, path: dir }, { another: true, from: panelId }) });
      entries.push('separator');
    }
    if (r) {
      entries.push({ id: 'copy', label: 'Copy path', icon: <Copy size={13} />, onSelect: () => void copyText(full(r.path), toast) });
      entries.push({ id: 'copy-rel', label: 'Copy relative path', onSelect: () => void copyText(r.path, toast) });
      if (!r.entry.blocked && canCreateIn(root, parentOf(r.path))) {
        entries.push('separator');
        entries.push({ id: 'rename', label: 'Rename or move…', icon: <PencilLine size={13} />, onSelect: () => void renameRow(r) });
        entries.push({ id: 'recycle', label: 'Recycle…', icon: <Trash2 size={13} />, hint: 'recoverable', onSelect: () => void recycleRow(r) });
      }
    }
    entries.push({ id: 'refresh', label: 'Refresh', icon: <RefreshCw size={13} />, onSelect: () => void load(dir) });
    openMenu({ x: at.x, y: at.y, entries, doc, label: r ? r.entry.name : 'Folder' });
  };

  const rootMenu = (el: HTMLElement) => {
    const entries: MenuEntry[] = (roots ?? []).map((r) => ({
      id: r.id,
      label: r.label,
      icon: r.readOnly ? <Lock size={13} /> : <Folder size={13} />,
      checked: r.id === rootId,
      onSelect: () => {
        if (r.id === followedRoot && context.mode === 'follow') setParams({ root: undefined, path: undefined });
        else {
          // choosing another folder pins the panel to it, so its label says what it shows
          if (context.mode === 'follow') dock.setContext(panelId, { mode: 'pinned', projectId: r.projectId ?? null });
          setParams({ root: r.id, path: undefined });
        }
      },
    }));
    openMenuAt(el, entries, 'Folder');
  };

  // the tree is one list: arrows move, Right opens a folder, Left closes it or goes to its parent, Enter opens
  const onTreeKey = (e: React.KeyboardEvent) => {
    if (!rows.length) return;
    const i = Math.max(0, rows.findIndex((r) => r.path === selected));
    const cur = rows[i]!;
    let next: Row | undefined;
    if (e.key === 'ArrowDown') next = rows[Math.min(rows.length - 1, i + 1)];
    else if (e.key === 'ArrowUp') next = rows[Math.max(0, i - 1)];
    else if (e.key === 'Home') next = rows[0];
    else if (e.key === 'End') next = rows[rows.length - 1];
    else if (e.key === 'ArrowRight' && cur.entry.kind === 'dir' && !cur.entry.blocked) {
      if (!expanded.has(cur.path)) toggle(cur.path);
      else next = rows[i + 1]?.depth === cur.depth + 1 ? rows[i + 1] : undefined;
    } else if (e.key === 'ArrowLeft') {
      if (cur.entry.kind === 'dir' && expanded.has(cur.path)) toggle(cur.path);
      else next = rows.find((r) => r.path === parentOf(cur.path));
    } else if (e.key === 'Enter') activate(cur, e.ctrlKey);
    else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      const el = treeRef.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(cur.path)}"]`);
      const b = el?.getBoundingClientRect();
      rowMenu(cur, { x: (b?.left ?? 0) + 24, y: b?.bottom ?? 0 }, e.currentTarget.ownerDocument);
    } else return;
    e.preventDefault();
    if (next) {
      setSelected(next.path);
      treeRef.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(next.path)}"]`)?.scrollIntoView({ block: 'nearest' });
    }
  };

  const top = dirs[''];
  return (
    <div className="sw-fill sw-explorer" ref={rootEl}>
      <div className="sw-ph ex-head">
        <button className="ex-root" onClick={(e) => rootMenu(e.currentTarget)} disabled={!roots?.length} aria-label={`Folder: ${root?.label ?? 'none'}. Change`} title={root?.path}>
          {root?.readOnly ? <Lock size={12} aria-hidden /> : <FolderOpen size={13} aria-hidden />}
          <span>{root?.label ?? (roots ? 'No folder' : 'Loading…')}</span>
          <ChevronDown size={11} aria-hidden />
        </button>
        <span className="grow" />
        {canCreateIn(root, selectedDir(selected, dirs)) ? (
          <button className="sw-icon-btn" onClick={() => void newFile(selectedDir(selected, dirs))} title="New file" aria-label="New file">
            <FilePlus2 size={13} />
          </button>
        ) : null}
        <button className={`sw-icon-btn${showHidden ? ' on' : ''}`} onClick={() => setParams({ showHidden: !showHidden })} aria-pressed={showHidden} title={showHidden ? 'Hide dot-files' : 'Show dot-files'} aria-label="Show hidden files">
          {showHidden ? <Eye size={13} /> : <EyeOff size={13} />}
        </button>
        <button className="sw-icon-btn" onClick={() => setExpanded(new Set(['']))} title="Collapse all" aria-label="Collapse all folders">
          <ChevronsDownUp size={13} />
        </button>
        <button
          className="sw-icon-btn"
          onClick={() => {
            loadRoots();
            for (const d of expanded) void load(d);
          }}
          title="Refresh"
          aria-label="Refresh"
        >
          <RefreshCw size={13} />
        </button>
      </div>
      <div className="ex-find">
        <div className="sw-search-field">
          <Search size={13} aria-hidden />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={`Find a file in ${root?.label ?? 'this folder'}`} aria-label="Find a file by name" onKeyDown={(e) => e.key === 'Escape' && setQuery('')} />
          {query ? (
            <button onClick={() => setQuery('')} aria-label="Clear">
              <X size={12} />
            </button>
          ) : null}
        </div>
      </div>
      {rootsError ? <p className="sw-quiet err">{rootsError}</p> : null}
      {roots && !roots.length ? <p className="tl-empty">No folders are available: add a project with a folder, or choose a notes folder in Settings.</p> : null}
      {found ? (
        <div className="tl-scroll ex-found" role="listbox" aria-label="Files found">
          {found.error ? <p className="sw-quiet err">{found.error}</p> : null}
          {!found.loading && !found.error && !found.results.length ? <p className="tl-empty">No file names match “{query.trim()}”.</p> : null}
          {found.results.map((f) => (
            <button key={f.path} role="option" aria-selected={selected === f.path} className={`ex-hit${selected === f.path ? ' sel' : ''}`} onClick={() => (setSelected(f.path), openFile(f.path))} onContextMenu={(e) => (e.preventDefault(), rowMenu({ path: f.path, depth: 0, entry: { name: f.name, kind: 'file' } }, { x: e.clientX, y: e.clientY }, e.currentTarget.ownerDocument))} title={f.path}>
              <KindIcon name={f.name} kind="file" />
              <span className="ex-hit-name">{f.name}</span>
              <span className="ex-hit-dir faint">{parentOf(f.path)}</span>
            </button>
          ))}
          {found.truncated ? <p className="tl-empty">More files match; keep typing to narrow it.</p> : null}
        </div>
      ) : (
        <div
          className="tl-scroll ex-tree"
          role="tree"
          aria-label={`${root?.label ?? 'Folder'} files`}
          tabIndex={0}
          ref={treeRef}
          onKeyDown={onTreeKey}
          onContextMenu={(e) => {
            if (e.target === e.currentTarget) {
              e.preventDefault();
              rowMenu(undefined, { x: e.clientX, y: e.clientY }, e.currentTarget.ownerDocument);
            }
          }}
        >
          {top?.loading && !top.entries ? <p className="sw-panel-loading pulse">Listing…</p> : null}
          {top?.error ? <p className="sw-quiet err">{top.error}</p> : null}
          {top?.entries && !rows.length ? <p className="tl-empty">This folder is empty{showHidden ? '' : ' (dot-files are hidden)'}.</p> : null}
          {rows.map((r) => (
            <TreeRow key={r.path} row={r} open={expanded.has(r.path)} sel={selected === r.path} state={r.entry.kind === 'dir' ? dirs[r.path] : undefined} onClick={(e) => activate(r, e.ctrlKey)} onToggle={() => toggle(r.path)} onMenu={(e) => (e.preventDefault(), setSelected(r.path), rowMenu(r, { x: e.clientX, y: e.clientY }, e.currentTarget.ownerDocument))} />
          ))}
          {top?.truncated ? <p className="tl-empty">This folder has more entries than are listed.</p> : null}
        </div>
      )}
      <div className="ex-foot faint">{root ? (root.readOnly ? `Read-only: nothing here can be changed from Lattice Aspect.${root.kind === 'vault' ? ' Choose which note folders can be edited in Settings.' : ''}` : root.kind === 'vault' ? `Editable: notes in ${(root.writable ?? []).join(', ')}. Everything else stays read-only; changes happen only when you save or create a note.` : 'Changes happen only when you save or create a file.') : ''}</div>
    </div>
  );
}

const selectedDir = (sel: string | undefined, dirs: Record<string, DirState>): string => {
  if (!sel) return '';
  if (dirs[sel]?.entries) return sel;
  return parentOf(sel);
};

function TreeRow({ row, open, sel, state, onClick, onToggle, onMenu }: { row: Row; open: boolean; sel: boolean; state?: DirState; onClick: (e: React.MouseEvent) => void; onToggle: () => void; onMenu: (e: React.MouseEvent<HTMLElement>) => void }) {
  const e = row.entry;
  const dir = e.kind === 'dir';
  return (
    <div
      className={`ex-row${sel ? ' sel' : ''}${e.hidden ? ' hidden' : ''}${e.blocked ? ' blocked' : ''}`}
      role="treeitem"
      aria-level={row.depth + 1}
      aria-expanded={dir && !e.blocked ? open : undefined}
      aria-selected={sel}
      aria-disabled={e.blocked ? true : undefined}
      data-path={row.path}
      style={{ paddingLeft: 6 + row.depth * 14 }}
      onClick={onClick}
      onContextMenu={onMenu}
      title={e.blocked ? `${e.name}: ${e.blocked}` : row.path + (e.size !== undefined ? ` · ${fmtBytes(e.size)}` : '')}
    >
      <span
        className="ex-twist"
        onClick={(ev) => {
          if (!dir || e.blocked) return;
          ev.stopPropagation();
          onToggle();
        }}
        aria-hidden
      >
        {dir && !e.blocked ? open ? <ChevronDown size={12} /> : <ChevronRight size={12} /> : null}
      </span>
      {e.blocked ? <Lock size={13} className="ex-ico" aria-hidden /> : <KindIcon name={e.name} kind={e.kind} open={open} />}
      <span className="ex-name">{e.name}</span>
      {state?.loading ? <span className="ex-meta faint">…</span> : state?.error ? <span className="ex-meta err">{state.error}</span> : e.blocked ? <span className="ex-meta faint">{e.blocked}</span> : null}
    </div>
  );
}

function KindIcon({ name, kind, open }: { name: string; kind: DirEntry['kind']; open?: boolean }) {
  if (kind === 'dir') return open ? <FolderOpen size={13} className="ex-ico dir" aria-hidden /> : <Folder size={13} className="ex-ico dir" aria-hidden />;
  const k = fileKind(name);
  const I = k === 'image' ? ImageIcon : k === 'video' ? Film : k === 'audio' ? Music : k === 'model' ? Box : k === 'code' ? FileCode2 : k === 'data' ? FileJson2 : k === 'doc' || k === 'pdf' ? FileText : File;
  return <I size={13} className={`ex-ico k-${k}`} aria-hidden />;
}

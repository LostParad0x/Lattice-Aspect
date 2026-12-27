import { useCallback, useEffect, useRef, useState } from 'react';
import { Box, ChevronDown, ChevronRight, FileCode2, FileJson, FileText, Folder, FolderOpen, Image as ImageIcon } from 'lucide-react';
import { fileKind, openerFor } from '../panels/fileKinds';
import { dock } from './dock';
import { wsApi, type DirEntry } from './api';

/**
 * The navigation's project tree (2026-10-11, the Build reference): the workspace project's folder, lazily, folders first.
 * A click opens a file in the editor group (or Media for images and video), never a second copy of an open file. The
 * file service decides what is listed and readable: refused paths (.git, credentials-like names) are not shown here;
 * the Explorer panel shows them with the reason.
 */
const MAX = 300;
type Listing = { entries: DirEntry[]; truncated: boolean } | { error: string };

function iconFor(name: string) {
  const k = fileKind(name);
  if (k === 'image' || k === 'video') return ImageIcon;
  if (k === 'model') return Box;
  if (k === 'data') return FileJson;
  if (k === 'code') return FileCode2;
  return FileText;
}

export function ProjectTree({ projectId, name }: { projectId: string; name: string }) {
  const root = `project:${projectId}`;
  const [listings, setListings] = useState<Record<string, Listing>>({});
  const [open, setOpen] = useState<Set<string>>(() => new Set(['']));
  const pending = useRef(new Set<string>());
  const load = useCallback((path: string) => {
    if (pending.current.has(path)) return;
    pending.current.add(path);
    wsApi
      .list(root, path)
      .then((r) => {
        const entries = r.entries.filter((e) => !e.hidden && !e.blocked && (e.kind === 'dir' || e.kind === 'file')).sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) : a.kind === 'dir' ? -1 : 1));
        setListings((l) => ({ ...l, [path]: { entries: entries.slice(0, MAX), truncated: r.truncated || entries.length > MAX } }));
        // the first look at a project opens its src folder, as an IDE would
        if (path === '' && entries.some((e) => e.kind === 'dir' && e.name === 'src')) setOpen((o) => (o.size === 1 ? new Set([...o, 'src']) : o));
      })
      .catch((e: Error) => setListings((l) => ({ ...l, [path]: { error: e.message } })))
      .finally(() => pending.current.delete(path));
  }, [root]);
  useEffect(() => {
    pending.current.clear();
    setListings({});
    setOpen(new Set(['']));
    load('');
  }, [load]);
  useEffect(() => {
    for (const p of open) if (!listings[p]) load(p);
  }, [open, listings, load]);
  const toggle = (path: string) => setOpen((o) => { const n = new Set(o); if (n.has(path)) n.delete(path); else n.add(path); return n; });

  const children = (path: string, depth: number): React.ReactNode => {
    const l = listings[path];
    if (!l) return <div className="ide-tree-note" style={{ paddingLeft: 10 + depth * 14 }}>Loading…</div>;
    if ('error' in l) return <div className="ide-tree-note err" style={{ paddingLeft: 10 + depth * 14 }} title={l.error}>Not readable</div>;
    return (
      <>
        {l.entries.map((e) => {
          const p = path ? `${path}/${e.name}` : e.name;
          if (e.kind === 'dir') {
            const isOpen = open.has(p);
            return (
              <div key={p} role="treeitem" aria-expanded={isOpen}>
                <button className={`ide-tree-row dir${isOpen ? ' open' : ''}`} style={{ paddingLeft: 6 + depth * 14 }} onClick={() => toggle(p)} title={p}>
                  {isOpen ? <ChevronDown size={13} className="ide-tree-chev" aria-hidden /> : <ChevronRight size={13} className="ide-tree-chev" aria-hidden />}
                  {isOpen ? <FolderOpen size={15} className="ide-tree-icon" aria-hidden /> : <Folder size={15} className="ide-tree-icon" aria-hidden />}
                  <span>{e.name}</span>
                </button>
                {isOpen ? <div role="group">{children(p, depth + 1)}</div> : null}
              </div>
            );
          }
          const Icon = iconFor(e.name);
          return (
            <button key={p} role="treeitem" className={`ide-tree-row file k-${fileKind(e.name)}`} style={{ paddingLeft: 25 + depth * 14 }} title={p} onClick={() => dock.openFile(root, p, openerFor(e.name))}>
              <Icon size={14} className="ide-tree-icon" aria-hidden />
              <span>{e.name}</span>
            </button>
          );
        })}
        {l.truncated ? <div className="ide-tree-note" style={{ paddingLeft: 25 + depth * 14 }}>More in the Explorer…</div> : null}
        {!l.entries.length ? <div className="ide-tree-note" style={{ paddingLeft: 25 + depth * 14 }}>Empty</div> : null}
      </>
    );
  };

  const rootOpen = open.has('');
  return (
    <div className="ide-tree" role="tree" aria-label={`${name} files`}>
      <button className="ide-tree-row root" onClick={() => toggle('')} aria-expanded={rootOpen} title={name}>
        {rootOpen ? <ChevronDown size={13} className="ide-tree-chev" aria-hidden /> : <ChevronRight size={13} className="ide-tree-chev" aria-hidden />}
        <FolderOpen size={15} className="ide-tree-icon" aria-hidden />
        <span>{name}</span>
      </button>
      {rootOpen ? <div role="group">{children('', 1)}</div> : null}
    </div>
  );
}

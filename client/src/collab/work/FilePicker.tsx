import { useEffect, useState } from 'react';
import { ArrowUp, File, Folder } from 'lucide-react';
import { onListKeyDown } from '../../components/ui';
import { wsApi, type DirEntry } from '../../workspaces/api';
import { artifactPathProblem } from '@shared/collab/artifacts';
import { bytesWords } from './words';

/**
 * Choosing a file of this PC's own folder for the shared project, the way the navigation's project tree lists a project
 * (the file service's `project:<id>` root, folders first, refused names left out with the reason the file service gives).
 * What is chosen is a project-relative path; the service resolves it again inside the same folder before anything is
 * read, so a path never selects a place outside it.
 */
const MAX = 400;
type Listing = { entries: DirEntry[]; truncated: boolean } | { error: string };

export function FilePicker({ localProjectId, value, onChoose }: { localProjectId: string; value: string; onChoose: (path: string) => void }) {
  const root = `project:${localProjectId}`;
  const [dir, setDir] = useState(() => (value.includes('/') ? value.slice(0, value.lastIndexOf('/')) : ''));
  const [listing, setListing] = useState<Listing | null>(null);
  useEffect(() => {
    let live = true;
    setListing(null);
    wsApi.list(root, dir)
      .then((r) => { if (live) setListing({ entries: r.entries.filter((e) => !e.hidden && (e.kind === 'dir' || e.kind === 'file')).sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) : a.kind === 'dir' ? -1 : 1)).slice(0, MAX), truncated: r.truncated }); })
      .catch((e: Error) => { if (live) setListing({ error: e.message }); });
    return () => { live = false; };
  }, [root, dir]);
  const up = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
  return <div className="ckt-picker">
    <div className="ckt-picker-bar">
      <button type="button" className="btn sm ghost" disabled={!dir} onClick={() => setDir(up)} aria-label="Up one folder"><ArrowUp size={12} aria-hidden /></button>
      <code className="ckt-break">{dir ? `${dir}/` : 'The project folder'}</code>
    </div>
    {!listing ? <p className="ckt-quiet" role="status">Reading the folder…</p> : 'error' in listing ? <p className="ckt-error" role="alert">This folder could not be read: {listing.error}</p> : listing.entries.length ? (
      <ul className="ckt-picker-list" role="listbox" aria-label="Files in this folder" onKeyDown={onListKeyDown}>
        {listing.entries.map((e) => {
          const p = dir ? `${dir}/${e.name}` : e.name;
          const refused = e.blocked ?? (e.kind === 'file' ? artifactPathProblem(p) : null);
          return <li key={p}>
            <button type="button" role="option" aria-selected={p === value} disabled={!!refused} className={`ckt-picker-row${p === value ? ' on' : ''}`} onClick={() => (e.kind === 'dir' ? setDir(p) : onChoose(p))} title={refused ? `Refused: ${refused}` : p}>
              {e.kind === 'dir' ? <Folder size={13} aria-hidden /> : <File size={13} aria-hidden />}
              <span className="grow ckt-clip">{e.name}</span>
              {refused ? <span className="faint tiny">refused</span> : e.kind === 'file' && e.size !== undefined ? <span className="faint tiny">{bytesWords(e.size)}</span> : null}
            </button>
          </li>;
        })}
      </ul>
    ) : <p className="faint tiny">This folder is empty.</p>}
    {listing && 'entries' in listing && listing.truncated ? <p className="faint tiny">Only the first entries are listed. Open the folder in the Explorer to see the rest.</p> : null}
  </div>;
}

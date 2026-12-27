import type { Project } from '@shared/types';
import { useApp } from '../store';

/** An explicit choice. An unavailable workspace project must never turn into an unrelated project. */
export const NO_PROJECT = 'none:';

type Location = Pick<Project, 'id' | 'name' | 'rootPath'>;

export function TeamProjectField({ projects, value, onChange, blocked, allowUnbound }: {
  projects: Location[]; value: string; onChange: (id: string) => void; blocked?: Record<string, string>; allowUnbound?: boolean;
}) {
  const selected = projects.find(p => p.id === value);
  const missing = value && value !== NO_PROJECT && !selected;
  return <>
    <label>{allowUnbound ? 'Project' : 'New project'}
      <select value={value} onChange={e => onChange(e.target.value)}>
        {!value && <option value="" disabled>Choose a project</option>}
        {missing && <option value={value} disabled>Project unavailable</option>}
        {projects.map(p => <option key={p.id} value={p.id} disabled={!!blocked?.[p.id]} title={blocked?.[p.id]}>{p.name} · {p.rootPath || 'No folder yet'}{blocked?.[p.id] ? ' (agents cannot work here)' : ''}</option>)}
        {allowUnbound && <option value={NO_PROJECT}>No project yet: bind one later</option>}
      </select>
    </label>
    {selected && !selected.rootPath && <div className="managed-actions">
      <span>Choose a folder for {selected.name} so teammates can use its files.</span>
      <button type="button" className="btn sm" onClick={() => useApp.getState().setModal({ kind: 'edit-project', projectId: selected.id })}>Choose project folder</button>
    </div>}
  </>;
}

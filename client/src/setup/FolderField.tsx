import { useId } from 'react';
import { BrowsePath } from './BrowsePath';

/** Picking a folder fills the draft. The form's existing Save or Create action still confirms it. */
export function FolderField({ label, value, placeholder, disabled, onChange }: {
  label: string; value: string; placeholder?: string; disabled?: boolean; onChange: (value: string) => void;
}) {
  const id = useId();
  return <div className="su-field">
    <label htmlFor={id}>{label}</label>
    <div className="sh-folder-row">
      <input id={id} className="input mono" value={value} title={value} placeholder={placeholder} disabled={disabled}
        onChange={e => onChange(e.target.value)} onBlur={e => { e.currentTarget.scrollLeft = e.currentTarget.scrollWidth; }} />
      <BrowsePath disabled={disabled} initialPath={value} onPick={onChange} />
    </div>
  </div>;
}

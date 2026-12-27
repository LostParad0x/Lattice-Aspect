import type { CSSProperties, ReactNode } from 'react';
import { Check, CircleAlert, Copy, Inbox, Pencil, Pin, Trash2, X } from 'lucide-react';
import { EmptyState } from '../../../components/EmptyState';
import { Part, SceneRoot } from './common';
import type { Scene, SceneProps } from './types';

/**
 * Controls and overlays (Theme Studio scene): every control the app draws with its own classes (base.css `btn`, `input`,
 * `select`, `textarea`; agents.css `seg`; settings.css `set-switch`, the Toggle of workspaces/settings/rows.tsx; the
 * checkbox and range the spatial shell tints) in its normal, hover, focused, disabled and invalid states; then a menu
 * (workspaces/Menu.tsx), a dialog (components/ui.tsx Modal), the toasts (workspaces/Shell.tsx), and the empty, loading and
 * error states panels draw (components/EmptyState.tsx, DockHost.tsx). Overlays are drawn in place, not portalled.
 *
 * The sample is inert. Its hover column shares the app’s hover rules via ths-ctl-hover. Focus is shown with
 * the same `--sw-focus` ring the app's `:focus-visible` rules use, since a page cannot hold focus on several controls.
 * The app gives fields no invalid look of their own: the invalid cell carries `aria-invalid` and the settings' error note.
 */

const FOCUS: CSSProperties = { boxShadow: 'var(--sw-focus)' };
const STATES = ['Normal', 'Hover', 'Focused', 'Disabled', 'Invalid'] as const;
type Kind = (typeof STATES)[number];

function Row({ name, cell }: { name: string; cell: (state: Kind) => ReactNode }) {
  return (
    <div className="ths-ctl-row">
      <p className="ths-ctl-name">{name}</p>
      <div className="ths-ctl-cells">
        {STATES.map((s) => (
          <div key={s} className={s === 'Hover' ? 'ths-ctl-cell ths-ctl-hover' : 'ths-ctl-cell'}>
            <span className="ths-ctl-state faint">{s}</span>
            {cell(s)}
          </div>
        ))}
      </div>
    </div>
  );
}

const none = <span className="faint">not used</span>;
const ERR = <p className="set-note err" role="alert">Sample message: this needs a value.</p>;

function button(className: string, label: ReactNode) {
  return (s: Kind) => (s === 'Invalid' ? none : <button type="button" className={className} disabled={s === 'Disabled'} style={s === 'Focused' ? FOCUS : undefined}>{label}</button>);
}

function Controls() {
  return (
    <div className="ths-ctls">
      <Row name="Button" cell={button('btn', 'Sample')} />
      <Row name="Small ghost button" cell={button('btn sm ghost', <><Copy size={12} /> Copy</>)} />
      <Row name="Primary button" cell={button('btn primary', 'Save sample')} />
      <Row name="Destructive button" cell={button('btn danger', <><Trash2 size={13} /> Delete sample</>)} />
      <Row name="Segmented choice" cell={(s) => s === 'Invalid' ? none : (
        <div className="seg" role="radiogroup" aria-label="Sample choice">
          <button type="button" aria-pressed="true" disabled={s === 'Disabled'} style={s === 'Focused' ? FOCUS : undefined}>Day</button>
          <button type="button" aria-pressed="false" disabled={s === 'Disabled'}>Week</button>
        </div>
      )} />
      <Row name="Text field" cell={(s) => (
        <div className="field">
          <input className="input" aria-label={`Sample text, ${s}`} placeholder="Sample text" defaultValue={s === 'Invalid' ? '' : s === 'Normal' ? '' : 'Sample'} readOnly disabled={s === 'Disabled'} aria-invalid={s === 'Invalid' || undefined} style={s === 'Focused' ? FOCUS : undefined} />
          {s === 'Invalid' ? ERR : null}
        </div>
      )} />
      <Row name="Select" cell={(s) => (
        <div className="field">
          <select className="select" aria-label={`Sample select, ${s}`} defaultValue={s === 'Invalid' ? '' : 'one'} disabled={s === 'Disabled'} aria-invalid={s === 'Invalid' || undefined} style={s === 'Focused' ? FOCUS : undefined}>
            <option value="">Choose one</option>
            <option value="one">Sample one</option>
            <option value="two">Sample two</option>
          </select>
          {s === 'Invalid' ? ERR : null}
        </div>
      )} />
      <Row name="Text area" cell={(s) => (
        <div className="field">
          <textarea className="textarea" rows={2} aria-label={`Sample text area, ${s}`} placeholder="Sample notes" defaultValue={s === 'Normal' || s === 'Invalid' ? '' : 'Sample notes'} readOnly disabled={s === 'Disabled'} aria-invalid={s === 'Invalid' || undefined} style={s === 'Focused' ? FOCUS : undefined} />
          {s === 'Invalid' ? ERR : null}
        </div>
      )} />
      <Row name="Switch (on, off)" cell={(s) => s === 'Invalid' ? none : (
        <span className="ths-pair">
          <input type="checkbox" role="switch" className="set-switch" aria-label="Sample switch on" defaultChecked readOnly disabled={s === 'Disabled'} style={s === 'Focused' ? FOCUS : undefined} />
          <input type="checkbox" role="switch" className="set-switch" aria-label="Sample switch off" readOnly disabled={s === 'Disabled'} />
        </span>
      )} />
      <Row name="Checkbox" cell={(s) => (
        <label className="managed-check">
          <input type="checkbox" defaultChecked={s !== 'Invalid'} readOnly disabled={s === 'Disabled'} aria-invalid={s === 'Invalid' || undefined} style={s === 'Focused' ? FOCUS : undefined} /> Sample
          {s === 'Invalid' ? ERR : null}
        </label>
      )} />
      <Row name="Range" cell={(s) => s === 'Invalid' ? none : <input type="range" min={0} max={10} defaultValue={6} readOnly aria-label={`Sample range, ${s}`} disabled={s === 'Disabled'} style={s === 'Focused' ? FOCUS : undefined} />} />
    </div>
  );
}

function MenuSample() {
  return (
    <div className="sw-menu ths-inplace" role="menu" aria-label="Sample menu">
      <div className="sw-menu-head">Sample menu</div>
      <button type="button" role="menuitem" className="sw-menu-item focus"><span className="mi-icon"><Pencil size={13} /></span><span className="mi-label">Rename (selected)</span><kbd className="mi-hint">F2</kbd></button>
      <button type="button" role="menuitemcheckbox" aria-checked="true" className="sw-menu-item"><span className="mi-icon"><Check size={13} /></span><span className="mi-label">Show sample tabs</span></button>
      <button type="button" role="menuitem" className="sw-menu-item"><span className="mi-icon"><Pin size={13} /></span><span className="mi-label">Pin</span></button>
      <div className="sw-menu-sep" role="separator" />
      <button type="button" role="menuitem" aria-disabled="true" className="sw-menu-item" disabled><span className="mi-icon" /><span className="mi-label">Restore (nothing saved)</span></button>
      <button type="button" role="menuitem" className="sw-menu-item danger"><span className="mi-icon"><Trash2 size={13} /></span><span className="mi-label">Remove sample</span></button>
    </div>
  );
}

function DialogSample() {
  return (
    <div className="ths-dim">
      <div className="modal-backdrop ths-inplace-fill">
        <div className="modal narrow ths-inplace" role="dialog" aria-modal="false" aria-label="Sample dialog">
          <div className="modal-head">
            <h2>Remove the sample workspace?</h2>
            <button type="button" className="btn ghost icon" aria-label="Close"><X /></button>
          </div>
          <div className="modal-body">
            <p className="small muted">Its panels close. The sample files stay where they are.</p>
          </div>
          <div className="modal-foot">
            <span className="grow" />
            <button type="button" className="btn ghost">Cancel</button>
            <button type="button" className="btn primary">Remove</button>
          </div>
        </div>
      </div>
    </div>
  );
}

function Toasts() {
  return (
    <div className="toasts ths-inplace" aria-label="Sample notices">
      <div className="toast info">Sample notice: the layout was saved.</div>
      <div className="toast ok">Sample done: three files written.</div>
      <div className="toast warn">Sample warning: the reading is 7 hours old.</div>
      <div className="toast danger">Sample error: the sample service did not answer.</div>
    </div>
  );
}

function render({ narrow }: SceneProps) {
  return (
    <SceneRoot id="controls" label="Controls and overlays" narrow={narrow}>
      <Part title="Controls in each state"><Controls /></Part>
      <div className="ths-overlays">
        <Part title="Menu · a selected, a checked, a disabled and a destructive item"><MenuSample /></Part>
        <Part title="Dialog over a dimmed strip"><DialogSample /></Part>
        <Part title="Notices · information, done, warning, error"><Toasts /></Part>
      </div>
      <div className="ths-states">
        <Part title="Empty">
          <EmptyState icon={Inbox} title="Nothing here yet" note="A sample panel with nothing to show.">
            <button type="button" className="btn sm">Add a sample</button>
          </EmptyState>
        </Part>
        <Part title="Loading"><div className="sw-panel-loading pulse" role="status">Reading sample items…</div></Part>
        <Part title="Error">
          <div className="sw-panel-unavailable" role="alert">
            <CircleAlert size={22} aria-hidden />
            <p>The sample items could not be read: the sample service did not answer.</p>
            <button type="button" className="btn sm">Try again</button>
          </div>
        </Part>
      </div>
    </SceneRoot>
  );
}

export const controlsScene: Scene = {
  id: 'controls',
  label: 'Controls and overlays',
  about: 'Buttons, fields, switches and choices in every state, plus a menu, a dialog, notices, and empty, loading and error screens.',
  render,
};

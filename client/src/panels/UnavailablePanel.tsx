import { TriangleAlert } from 'lucide-react';
import { dock } from '../workspaces/dock';
import { shellNavigator } from '../store';
import type { PanelProps } from './types';

/**
 * A panel this version cannot show: a type written by a newer build, or one whose tool is not available here. Its
 * record is kept as it is (so a newer build shows it again), and it can be closed like any other panel.
 */
export default function UnavailablePanel({ panelId, params }: PanelProps<{ originalType?: string; reason?: string; module?: string }>) {
  // a panel of a module that is switched off (upgrade plan 5.2): one plain line, and the way to turn the module on
  if (params.module) {
    return (
      <div className="sw-panel-unavailable" role="note">
        <p>{params.reason}</p>
        <div className="sw-row">
          <button className="btn sm" onClick={() => shellNavigator()?.openSettings('modules')}>Turn it on in Settings</button>
          <button className="btn sm ghost" onClick={() => void dock.close(panelId)}>Close this panel</button>
        </div>
      </div>
    );
  }
  return (
    <div className="sw-panel-unavailable" role="note">
      <TriangleAlert size={20} aria-hidden />
      <p>
        {params.reason ?? 'This panel cannot be shown here.'} {params.originalType ? <span className="mono">({params.originalType})</span> : null}
      </p>
      <p className="faint small">Its place and settings are kept unchanged, so a version that knows it shows it again.</p>
      <button className="btn sm ghost" onClick={() => void dock.close(panelId)}>
        Close this panel
      </button>
    </div>
  );
}

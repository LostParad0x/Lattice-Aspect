import type { PanelProps } from './types';
import { LocalModelsSection, type LocalPlace, type LocalTab } from './LocalModels';
import './platform.css';

/**
 * Local models as a panel of its own (2026-11-22). Until then it was a section at the foot of System; the owner asked
 * for it to be its own place ("why is that in settings at all?!"), since it is somewhere people work, not a setting.
 * Since 2026-11-24 it is four tabs (LocalModels.tsx): Recommended, Find a model, On this PC and Advanced. The top tab the
 * person picks is kept while the panel is open; `localPlace` only names a tab to open on. Advanced's inner tab, or the walk
 * (`setup`), is `localTab`, kept with the workspace, so Start here and the palette can open it on the walk and each panel
 * keeps its own. Opening it on the walk lands on Recommended, the card, with the walk waiting under Advanced. It belongs to
 * the Local models module (registry.ts), so it is offered nowhere while that module is off. Opening it reads; nothing is
 * installed, downloaded or started until one of its own buttons is pressed.
 */
export default function LocalModelsPanel({ visible, params, setParams, context }: PanelProps<{ localTab?: LocalTab; localPlace?: LocalPlace }>) {
  return (
    <div className="sw-fill lm-panel">
      <LocalModelsSection visible={visible} tab={params.localTab} onTab={(t) => setParams({ localTab: t })} place={params.localPlace} workspaceProject={context.projectId} />
    </div>
  );
}

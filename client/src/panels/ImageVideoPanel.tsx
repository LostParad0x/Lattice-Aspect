import type { PanelProps } from './types';
import { LocalMediaSection } from './LocalMedia';
import { modeOf, setupTabOf, type MediaParams } from './media-modes';
import { dock } from '../workspaces/dock';
import './platform.css';

/**
 * Image and video (cockpit plan M1, 2026-11-22; docs/LOCAL-MEDIA.md): ComfyUI as an engine, in a panel of its own with a
 * navigation entry after Local models (the owner's rule that day: a feature people work in is its own panel, never a block
 * inside System, Settings or another feature's panel). Two modes, the owner's (Creative Studio and the Advanced Workflow
 * Editor), with Setup behind a door they share (media-modes.ts). The mode (`mediaMode`), Setup's tab (`mediaTab`) and the
 * editor's profile (`editorProfile`) are this panel's own parameters, kept with the workspace; a workspace saved with the
 * Generate tab opens Creative Studio. It belongs to the Image and video module (registry.ts), so it is offered nowhere while
 * that is off. Opening it reads; nothing is started until a Start is pressed. Open ComfyUI opens ComfyUI's page on 127.0.0.1
 * in an isolated Browser panel, the way a link in Notes or the Editor does; the editor shows it in the panel itself.
 */
export default function ImageVideoPanel({ panelId, visible, params, setParams, popout }: PanelProps<MediaParams>) {
  return (
    <div className="sw-fill lm-panel">
      <LocalMediaSection
        visible={visible}
        panelId={panelId}
        popout={popout}
        mode={modeOf(params)}
        onMode={(m) => setParams({ mediaMode: m })}
        tab={setupTabOf(params)}
        onTab={(t) => setParams({ mediaTab: t })}
        editorProfile={params.editorProfile}
        onEditorProfile={(id) => setParams({ editorProfile: id })}
        onOpen={(url) => void dock.open('browser', { url, trusted: true }, { another: true, from: panelId })}
      />
    </div>
  );
}

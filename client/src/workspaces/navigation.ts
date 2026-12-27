import type { ShellNavigator } from '../store';
import { useApp } from '../store';
import { dock } from './dock';
import { useWorkspaces } from './store';

/**
 * Panel navigation for the existing views: each "open this" opens or focuses the right panel in the active workspace.
 * A conversation opens in the panel already showing that session (or a new one beside it); a project, the Canvas or
 * Live Activity open in the workspace's own panel of that kind, a new one beside the panel that asked (the one in
 * use). Nothing is sent, started or retargeted: a panel that shows a pinned resource (a composer's session, an
 * editor's file, a terminal) is never repointed at something else.
 */
// Every "new agent" opens the New agent panel (startAgentFrom); the old dialog is no longer mounted (2026-11-03).
export function makeNavigator(opts: { openSettings?: (section?: 'remote' | 'voice' | 'modules' | 'usage') => void; closeSettings?: () => void }): ShellNavigator {
  const ensure = () => !!useWorkspaces.getState().active() && !!dock.api;
  // the panel the request came from (the one in use), so what it opens goes beside it, not somewhere far away
  const from = () => useWorkspaces.getState().activePanelId ?? undefined;
  return {
    openProject(id) {
      if (!ensure()) return;
      dock.open('projects', { projectId: id }, { from: from() });
    },
    openAgents(filter, key) {
      if (!ensure()) return;
      if (key) {
        this.openConversation(key);
        return;
      }
      const id = dock.open('agents', {}, { from: from() });
      if (id && filter?.projectId) dock.setContext(id, { mode: 'pinned', projectId: filter.projectId });
    },
    openConversation(key) {
      if (!ensure()) return;
      dock.open('conversation', { sessionKey: key }, { from: from() });
    },
    openCanvas(scope, _focus) {
      if (!ensure()) return;
      // the Canvas panel reads the focus request from the store (canvasRequest), as the view did
      dock.open('canvas', { scope });
    },
    openLiveActivity(req) {
      if (!ensure()) return;
      const id = dock.open('activity', { ...(req.session ? { session: req.session } : {}), ...(req.eventId ? { eventId: req.eventId } : {}) }, { from: from() });
      if (id && req.projectId) {
        const rec = useWorkspaces.getState().active()?.panels[id];
        if (rec && rec.context.mode !== 'linked' && rec.context.projectId !== req.projectId && useWorkspaces.getState().active()?.projectId !== req.projectId) dock.setContext(id, { mode: 'pinned', projectId: req.projectId });
      }
    },
    startAgentFrom(draft) {
      const id = dock.open('new-managed', { provider: draft.provider, projectId: draft.projectId, brief: draft.text }, { another: true });
      if (id) dock.setContext(id, { mode: 'pinned', projectId: draft.projectId });
    },
    openNote(path, heading) {
      if (!ensure()) {
        useApp.setState({ modal: { kind: 'note', path, ...(heading ? { heading } : {}) } });
        return;
      }
      dock.open('memory', { path, ...(heading ? { heading } : {}) });
    },
    openSettings(section) {
      opts.openSettings?.(section);
    },
    openLocalModels() {
      // Settings is a dialog over the workspace: it closes, so the panel it opened is seen
      opts.closeSettings?.();
      dock.open('local-models', {}, { from: from() });
    },
  };
}

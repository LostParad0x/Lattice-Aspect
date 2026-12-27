import { lazy, Suspense, useEffect, useMemo } from 'react';
import type { CanvasHost } from '../canvas/CanvasView';
import { dock } from '../workspaces/dock';
import { useLiveProjects } from '../workspaces/hooks';
import { useWorkspaces } from '../workspaces/store';
import { useHostWorkspace } from '../workspaces/host';
import { moduleOn } from '../modules';
import type { PanelProps } from './types';

const CanvasView = lazy(() => import('../canvas/CanvasView'));
const TeamCanvas = lazy(() => import('../canvas/TeamCanvas'));

/**
 * The Canvas, as a workspace tool: its own cards, associations, collaboration links, attention and handoffs through
 * the outbox, with its own layout store. It works through the workspace rather than beside it: its scope is the
 * panel's (follow the workspace's project or pin one, from the line under the tab), a card's conversation opens as a
 * Conversation panel beside it, and in a link group the selected card leads the linked panels (Live Activity shows that
 * agent). Docking moves the panel, never the cards in it, and a saved line still sends nothing. With a team scope
 * (`team:<id>`) it shows that Team Workspace: teammates and their working relationships.
 */
export default function CanvasPanel({ panelId, params, setParams, context, setTitle, visible }: PanelProps<{ scope?: string }>) {
  const projects = useLiveProjects();
  const boundTeam = useHostWorkspace((w) => w?.teamId);
  const scope = params.scope ?? (boundTeam ? `team:${boundTeam}` : context.projectId ? `project:${context.projectId}` : 'all');
  const name = scope.startsWith('project:') ? projects.find((p) => `project:${p.id}` === scope)?.name : undefined;
  useEffect(() => setTitle(scope.startsWith('team:') ? 'Team map' : name ? `Canvas: ${name}` : 'Canvas'), [name, scope, setTitle]);
  const linked = context.mode === 'linked' ? (context.group ?? 'a') : undefined;
  const host = useMemo<CanvasHost>(
    () => ({
      openConversation: (key) => dock.open('conversation', { sessionKey: key }, { from: panelId }),
      onSelect: (sel) => {
        if (linked) useWorkspaces.getState().setLink(linked, { ...sel, source: panelId });
      },
    }),
    [panelId, linked],
  );
  return (
    <div className="sw-fill sw-canvas">
      <Suspense fallback={<div className="sw-quiet pulse">Loading the Canvas…</div>}>
        {/* a team's map is the core's; the "Agents canvas" it leads to is the Canvas module's, offered only while that is on */}
        {scope.startsWith('team:') ? <TeamCanvas teamId={scope.slice(5)} visible={visible} {...(moduleOn('canvas') ? { leave: () => setParams({ scope: context.projectId ? `project:${context.projectId}` : 'all' }) } : {})} /> : <CanvasView scope={scope} host={host} />}
      </Suspense>
    </div>
  );
}

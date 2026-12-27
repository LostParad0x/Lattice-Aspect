import type { ComponentType } from 'react';
import { ArtifactsTab } from './ArtifactsTab';
import { IssuesTab } from './IssuesTab';

/**
 * Package P1's work tabs for the shared project's workspace (the shell's tab registry, client/src/collab/project/tabs.ts,
 * takes entries of this shape; the director registers them at merge). Evidence is shown on the issue and the artifact it
 * belongs to, inside these two. Each tab takes only the project's id.
 */
export { ArtifactsTab, IssuesTab };
export const WORK_TABS: ReadonlyArray<{ id: string; label: string; component: ComponentType<{ projectId: string }> }> = [
  { id: 'artifacts', label: 'Artifacts', component: ArtifactsTab },
  { id: 'issues', label: 'Issues', component: IssuesTab },
];

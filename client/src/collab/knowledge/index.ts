import type { ComponentType } from 'react';
import { KnowledgeTab } from './KnowledgeTab';
import { DecisionsTab } from './DecisionsTab';

/**
 * Package P1's knowledge tabs for the shared project's workspace (the shell's tab registry, client/src/collab/project/
 * tabs.ts, takes entries of this shape; the director registers them at merge). Each tab takes only the project's id.
 */
export { KnowledgeTab, DecisionsTab };
export const KNOWLEDGE_TABS: ReadonlyArray<{ id: string; label: string; component: ComponentType<{ projectId: string }> }> = [
  { id: 'knowledge', label: 'Knowledge', component: KnowledgeTab },
  { id: 'decisions', label: 'Decisions', component: DecisionsTab },
];

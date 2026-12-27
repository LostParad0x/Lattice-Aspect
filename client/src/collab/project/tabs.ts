import type { ComponentType } from 'react';
import type { CollabProjectDetail, CollabProjectSummary } from '@shared/collab/api';
import { DocumentsTab } from '../documents';
import { RoomTab } from '../room/RoomTab';
import { SourceTab } from '../source';
import { KNOWLEDGE_TABS } from '../knowledge';
import { WORK_TABS } from '../work';
import { AgentsTab } from '../agents';
import { ComputersTab, PreviewsTab, TerminalsTab } from '../share';
import { AdminTab } from '../admin';
import { HostingTab } from '../hosting';
import { WakeTab } from '../wake';

/**
 * The shared project's workspace tabs (package 3E). Each package that brings a part of a shared project people work in
 * (documents, source, knowledge, artifacts, agents, call, terminals, admin) appends one line here when its tab exists:
 * no tab is registered before it works. The first tab, People and connection, is the workspace's own (3A's project
 * detail, where it always was) and is not in this list.
 *
 * A tab's id is what the panel's layout keeps (`tab`): lowercase letters, digits and dashes, at most 32, never `project`.
 */
export interface ProjectTabProps {
  projectId: string;
  /** The project's detail as the routes package answers it (members with their names, state, role); absent while it is read. */
  detail?: CollabProjectDetail;
  /** The project's row from the list, while the detail is read. */
  summary?: CollabProjectSummary;
  /** Whether the panel is on screen: reads poll only while it is. */
  visible: boolean;
}
export interface ProjectTab { id: string; label: string; component: ComponentType<ProjectTabProps> }

/** A tab from a package that takes only the project's id: it is given the other props too and ignores them. */
const plain = (t: { id: string; label: string; component: ComponentType<{ projectId: string }> }): ProjectTab => ({ id: t.id, label: t.label, component: t.component as ComponentType<ProjectTabProps> });

export const PROJECT_TABS: ProjectTab[] = [
  { id: 'room', label: 'Room', component: RoomTab },
  { id: 'computers', label: 'Computers', component: ComputersTab }, // 2026-12-22: using each other's computers; early, so a narrow panel shows it
  { id: 'documents', label: 'Documents', component: DocumentsTab },
  { id: 'source', label: 'Source', component: SourceTab },
  ...WORK_TABS.map(plain),
  ...KNOWLEDGE_TABS.map(plain),
  { id: 'agents', label: 'Agents', component: AgentsTab },
  plain({ id: 'wake', label: 'Wake-ups', component: WakeTab }), // list 2: what may wake this PC's agents from the room
  { id: 'hosting', label: 'Hosting', component: HostingTab },
  { id: 'terminals', label: 'Terminals', component: TerminalsTab },
  { id: 'previews', label: 'Previews', component: PreviewsTab },
  { id: 'admin', label: 'Administration', component: AdminTab },
];

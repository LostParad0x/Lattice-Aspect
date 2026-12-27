/**
 * Package P3's Terminals and Previews tabs for the shared project's workspace (3E's tab registry,
 * client/src/collab/project/tabs.ts): register `{ id: 'terminals', label: 'Terminals', component: TerminalsTab }` and
 * `{ id: 'previews', label: 'Previews', component: PreviewsTab }`. Each component takes `{ projectId }`.
 */
export { TerminalsTab } from './TerminalsTab';
export { PreviewsTab } from './PreviewsTab';
/** `{ id: 'computers', label: 'Computers' }` (2026-12-22): using each other's computers. */
export { ComputersTab } from './ComputersTab';

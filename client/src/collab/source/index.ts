/**
 * The shared project's Source tab (package P2): proposals, review and integration. The workspace shell's tab registry
 * (3E, `client/src/collab/project/tabs.ts`) mounts it as `{ id: 'source', label: SOURCE_TAB_LABEL, component: SourceTab }`;
 * it takes `{ projectId }` and reads everything else itself.
 */
export { SourceTab } from './SourceTab';
export const SOURCE_TAB_ID = 'source';
export const SOURCE_TAB_LABEL = 'Source';

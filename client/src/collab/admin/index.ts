/**
 * Package P3's Administration tab for the shared project's workspace (3E's tab registry,
 * client/src/collab/project/tabs.ts): register `{ id: 'admin', label: 'Administration', component: AdminTab }`. The
 * component takes `{ projectId }`. `WhoCanAccess` is for any tab that shows a restricted resource:
 * `<WhoCanAccess projectId={id} resourceId={rid} />` (or `scopeId`).
 */
export { AdminTab } from './AdminTab';
export { WhoCanAccess } from './WhoCanAccess';

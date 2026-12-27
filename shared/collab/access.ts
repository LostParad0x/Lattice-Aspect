import { z } from 'zod/v3';

/**
 * Shared projects: roles and capabilities (BRIEF.md 4.1; docs/collab/ARCHITECTURE.md, decision 8). A role is a preset
 * over capabilities; a member can be given a few capabilities beyond their role (MEMBER_GRANTS); a resource's scope can
 * add or take away content capabilities for one person; a device's owner gives execution grants for their own device.
 * The one function that intersects all of it is server/collab/core/access.ts `effectiveAccess`.
 */

export const ROLES = ['owner', 'maintainer', 'contributor', 'reviewer', 'viewer'] as const;
export type Role = (typeof ROLES)[number];
export const ROLE_LABEL: Record<Role, string> = { owner: 'Owner', maintainer: 'Maintainer', contributor: 'Contributor', reviewer: 'Reviewer', viewer: 'Viewer' };
/** Higher is more. Used to refuse a member raising their own role. */
export const ROLE_RANK: Record<Role, number> = { viewer: 0, reviewer: 1, contributor: 2, maintainer: 3, owner: 4 };

export const CAPABILITIES = [
  'read', 'discuss', 'suggest', 'edit', 'tasks.status', 'tasks.manage',
  'integrate', 'members.manage', 'ownership.manage', 'hosting.manage', 'publish', 'deploy', 'credentials.external',
] as const;
export type Capability = (typeof CAPABILITIES)[number];
export const CAPABILITY_LABEL: Record<Capability, string> = {
  read: 'Read granted project material',
  discuss: 'Discuss, comment and review',
  suggest: 'Suggest changes and comment on shared documents',
  edit: 'Edit shared documents and propose files or code',
  'tasks.status': 'Set the review status of tasks and issues',
  'tasks.manage': 'Manage ordinary tasks and issues',
  integrate: 'Integrate accepted source changes',
  'members.manage': 'Invite members and manage ordinary membership',
  'ownership.manage': 'Change ownership and the deletion policy',
  'hosting.manage': 'Move hosting and run recovery',
  publish: 'Publish',
  deploy: 'Deploy',
  'credentials.external': 'Use external credentials',
};
export const capabilitySchema = z.enum(CAPABILITIES);
export const roleSchema = z.enum(ROLES);

/**
 * Capabilities that belong to material in a scope. A scope override adds or takes away only these; the others are about
 * the project as a whole and come from the role and member grants alone.
 */
export const CONTENT_CAPABILITIES: readonly Capability[] = ['read', 'discuss', 'suggest', 'edit', 'tasks.status', 'tasks.manage'];
export const isContentCapability = (c: Capability): boolean => CONTENT_CAPABILITIES.includes(c);

/** The two choices the 4.1 table leaves to the project: whether viewers may discuss, and whether contributors manage tasks. */
export interface ProjectPolicy {
  viewersDiscuss: boolean;
  contributorsManageTasks: boolean;
}
/** "No by default" for viewers; contributors manage ordinary tasks unless the owner turns it off. */
export const DEFAULT_POLICY: ProjectPolicy = { viewersDiscuss: false, contributorsManageTasks: true };
export const policySchema = z.object({ viewersDiscuss: z.boolean(), contributorsManageTasks: z.boolean() }).strict();

/**
 * A role's preset, row by row from the 4.1 table. "Explicit grant" and "Delegated grant" cells are not in the preset:
 * they come from MEMBER_GRANTS. Publishing, deploying and external credentials are in no preset, the owner's included:
 * they always need an explicit project grant and a device grant.
 */
export function rolePreset(role: Role, policy: ProjectPolicy = DEFAULT_POLICY): Capability[] {
  switch (role) {
    case 'owner': return ['read', 'discuss', 'suggest', 'edit', 'tasks.status', 'tasks.manage', 'integrate', 'members.manage', 'ownership.manage', 'hosting.manage'];
    case 'maintainer': return ['read', 'discuss', 'suggest', 'edit', 'tasks.status', 'tasks.manage', 'integrate'];
    case 'contributor': return ['read', 'discuss', 'suggest', 'edit', 'tasks.status', ...(policy.contributorsManageTasks ? (['tasks.manage'] as const) : [])];
    case 'reviewer': return ['read', 'discuss', 'suggest', 'tasks.status'];
    case 'viewer': return ['read', ...(policy.viewersDiscuss ? (['discuss'] as const) : [])];
  }
}

/**
 * Capabilities a member can be given beyond their role: who may give each (the lowest role that may), and to which roles.
 * A grant that no longer fits after a role change is dropped with the change.
 */
export const MEMBER_GRANTS: Partial<Record<Capability, { by: 'owner' | 'maintainer'; to: readonly Role[] }>> = {
  integrate: { by: 'maintainer', to: ['contributor'] },
  'members.manage': { by: 'owner', to: ['maintainer'] },
  'hosting.manage': { by: 'owner', to: ['maintainer'] },
  publish: { by: 'owner', to: ['owner', 'maintainer', 'contributor'] },
  deploy: { by: 'owner', to: ['owner', 'maintainer', 'contributor'] },
  'credentials.external': { by: 'owner', to: ['owner', 'maintainer', 'contributor'] },
};

/** What a device's owner can allow another member's request to make their device do. */
export const EXECUTION_ACTIONS = ['agent.run', 'tool.use', 'terminal.observe', 'terminal.input', 'preview.view', 'preview.interact', 'publish', 'deploy', 'credentials.external'] as const;
export type ExecutionAction = (typeof EXECUTION_ACTIONS)[number];
export const executionActionSchema = z.enum(EXECUTION_ACTIONS);
/**
 * Actions that need the project grant of the same name and a device grant, even when the requester owns the device:
 * the brief asks for both, explicitly, every time.
 */
export const EXPLICIT_ACTIONS: readonly ExecutionAction[] = ['publish', 'deploy', 'credentials.external'];
export const EXECUTION_ACTION_LABEL: Record<ExecutionAction, string> = {
  'agent.run': 'Run an offered agent',
  'tool.use': 'Use an offered tool',
  'terminal.observe': 'Watch an offered terminal',
  'terminal.input': 'Type into an offered terminal',
  'preview.view': 'View an offered preview',
  'preview.interact': 'Interact with an offered preview',
  publish: 'Publish',
  deploy: 'Deploy',
  'credentials.external': 'Use external credentials',
};

import type { AppContext } from '../../app.js';
import { createProject } from '../../projects/create.js';
import { projectRootProblem, rootPlaces } from '../../projects/roots.js';
import { defaultPlaces } from '../../platform/agent-detect.js';
import type { CollabPorts } from '../service.js';

/**
 * What the Shared projects service reads of the rest of the app (package 2E), each read from the context at the moment it
 * is used, so a service a test swaps in, or a notification center that is off, is the one that counts:
 *   - the local projects (data/workspace.json), never changed here;
 *   - createProject, the one way a project is made (a project made for a join);
 *   - the folder rules every project's folder keeps (projects/roots.ts), allowing a folder that is not there yet;
 *   - the notification center's Shared projects notices, nothing while the notifications module is off.
 */
export function collabPorts(ctx: AppContext): CollabPorts {
  return {
    projects: () => ctx.store.state.projects,
    createProject: (input) => createProject(ctx, { name: input.name, kind: 'code', description: '', rootPath: input.rootPath, tags: [] }, `Project created to join a shared project: ${input.name}`),
    rootProblem: (folder) => projectRootProblem(folder, rootPlaces(ctx.config), { allowMissing: true }),
    notify: (due) => { ctx.notifications?.collab(due); },
    // the ports Lattice Aspect itself listens on, from the running configuration: the service, the remote door, the dev
    // page and the MCP gateway (AOS_MCP_PORT, as the agent detection reads it), never to receive the relay grant
    ownPorts: () => [ctx.config.port, ctx.config.remotePort, ctx.config.clientDevPort, defaultPlaces().gatewayPort].filter((p) => Number.isInteger(p) && p > 0),
    // a relay service on this PC is for development only, behind an explicit switch
    devLoopback: () => process.env[COLLAB_DEV_LOOPBACK_ENV] === '1',
  };
}

/** The development switch that allows a relay service address on this PC (never one of the app's own ports). */
export const COLLAB_DEV_LOOPBACK_ENV = 'AGENTIC_OS_COLLAB_DEV_LOOPBACK';

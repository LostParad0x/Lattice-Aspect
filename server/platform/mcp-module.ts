import type { Hono } from 'hono';
import type { ServerModule } from '../modules/registry.js';
import { registerAssistantRoutes } from '../connections/routes.js';
import { registerGatewayProposalRoute } from '../workspaces/proposal-routes.js';
import { deliveryKey } from './mcp-inbox.js';
import { registerGatewayRoutes } from './routes.js';

/**
 * The MCP gateway module (upgrade plan 5.2, 2026-11-11; docs/MODULES.md, docs/MCP-GATEWAY.md): the service's side of the
 * gateway, which is a separate program. It owns everything under /api/platform/mcp/ (messages, conversations, the vault
 * tools, events, voice actions, workspace proposals), the readiness list, setting an agent up for the gateway, and the
 * assistants in Connections. With "modules": { "mcp-gateway": false } each of those says the module is off, the
 * gateway's key opens no read (app.ts gatewayRead), no delivery key is made, its three health checks are not listed and
 * the gateway's port is not probed. Off on a new install: this install does not start the gateway for you yet.
 */
export const mcpGatewayModule: ServerModule = {
  id: 'mcp-gateway',
  // the delivery key the gateway asks with: made at start (registering the routes reads it too, as before 5.2)
  start(ctx) {
    deliveryKey(ctx.config.dataDir);
  },
  routes(api, ctx) {
    const hono = api as unknown as Hono;
    registerGatewayRoutes(hono, ctx);
    registerGatewayProposalRoute(hono, ctx);
    registerAssistantRoutes(hono, ctx);
  },
};

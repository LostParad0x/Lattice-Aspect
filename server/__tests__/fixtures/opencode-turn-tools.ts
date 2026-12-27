import { createServer } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { registerTurnToolRoutes } from '../../agents/managed/turn-tool-routes.js';
import type { TurnToolRegistry } from '../../agents/managed/turn-tools.js';

/** Serve only the authenticated tool routes for this disposable registry, on a port reserved by the OS. */
export async function openCodeTurnTools(registry: TurnToolRegistry) {
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('listener', { door: false, origins: [] }); await next(); });
  registerTurnToolRoutes(app.basePath('/api'), registry);
  const server = createServer(getRequestListener(app.fetch));
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The disposable turn-tool listener has no TCP port.');
  return { port: address.port, close: () => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }) };
}

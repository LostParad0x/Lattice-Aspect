import type { Context } from 'hono';
import { canvasAssociateSchema, canvasImportSchema, canvasLayoutResetSchema, canvasLayoutSaveSchema, canvasLinkSchema, canvasRemoveSchema, canvasScopeSchema } from '../../shared/schemas.js';
import { body, fail, type ErrWithCode } from '../lib/http.js';
import type { ServerModule } from '../modules/registry.js';
import type { CanvasService } from './service.js';

/**
 * The Canvas module (upgrade plan 5.2, 2026-11-11; docs/MODULES.md): agents as cards, their layout, and the project links
 * and collaboration links made on it. Its service is made through the registry (createContext, modules.make), so with
 * "modules": { "canvas": false } there is none, its routes say the module is off and the export leaves the canvas out.
 * The links already made are orchestration's records and stay: the agents list still reads a project link. A team's own
 * map is the Team Workspace's (it reads the teams API), so it still shows. The routes are as they were in server/routes.ts;
 * none of them sends anything.
 */
const notFound = (what: string): ErrWithCode => Object.assign(new Error(`${what} not found`), { code: 'NOT_FOUND' });

export const canvasModule: ServerModule = {
  id: 'canvas',

  routes(api, ctx) {
    const { orchestration } = ctx;
    const canvas = (): CanvasService => { if (!ctx.canvas) throw Object.assign(new Error('The Canvas is not running in this service.'), { code: 'UNAVAILABLE' }); return ctx.canvas; };
    const wrap = (fn: (c: Context) => unknown) => async (c: Context) => {
      try {
        return c.json(await fn(c));
      } catch (err) {
        return fail(c, err);
      }
    };
    const scopeParam = (c: Context) => {
      const parsed = canvasScopeSchema.safeParse(c.req.query('scope') ?? 'all');
      if (!parsed.success) throw Object.assign(new Error('Not a canvas scope'), { code: 'BAD_REQUEST' });
      return parsed.data;
    };
    const relId = (c: Context, prefix: 'asc' | 'lnk') => {
      const id = c.req.param('id') ?? '';
      if (!new RegExp(`^${prefix}_[a-z0-9]{6,60}$`).test(id)) throw notFound(prefix === 'asc' ? 'Project link' : 'Collaboration link');
      return id;
    };
    api.get('/canvas', wrap((c) => canvas().view(scopeParam(c), { fresh: c.req.query('fresh') === '1' })));
    api.get('/canvas/candidates', wrap((c) => canvas().candidates((c.req.query('q') ?? '').slice(0, 200))));
    api.put('/canvas/layout', wrap(async (c) => {
      const input = await body(c, canvasLayoutSaveSchema);
      return canvas().saveLayout(input.scope, input.baseRev, input.layout);
    }));
    api.post('/canvas/layout/reset', wrap(async (c) => {
      const input = await body(c, canvasLayoutResetSchema);
      return canvas().resetLayout(input.scope, input.baseRev);
    }));
    api.post('/canvas/associations', wrap(async (c) => orchestration.associate(await body(c, canvasAssociateSchema))));
    api.post('/canvas/associations/:id/remove', wrap(async (c) => orchestration.unassociate(relId(c, 'asc'), (await body(c, canvasRemoveSchema)).knownRev)));
    api.post('/canvas/links', wrap(async (c) => orchestration.link(await body(c, canvasLinkSchema))));
    api.post('/canvas/links/:id/remove', wrap(async (c) => orchestration.unlink(relId(c, 'lnk'), (await body(c, canvasRemoveSchema)).knownRev)));
    api.get('/canvas/export', (c) => {
      try {
        const data = canvas().exportData();
        c.header('Content-Disposition', `attachment; filename="agentic-os-canvas-${data.exportedAt.slice(0, 19).replace(/[:T]/g, '-')}.json"`);
        return c.json(data);
      } catch (err) {
        return fail(c, err);
      }
    });
    api.post('/canvas/import', wrap(async (c) => {
      let raw: unknown;
      try {
        raw = await c.req.json();
      } catch {
        throw Object.assign(new Error('Request body must be JSON'), { code: 'BAD_REQUEST' });
      }
      // a file from a newer build is refused before its contents are read further
      const version = (raw as { schemaVersion?: unknown })?.schemaVersion;
      if (typeof version === 'number' && version > 1) throw Object.assign(new Error(`This canvas file was exported by a newer Lattice Aspect (schema ${version}). Nothing was imported.`), { code: 'BAD_REQUEST' });
      const parsed = canvasImportSchema.safeParse(raw);
      if (!parsed.success) throw Object.assign(new Error('That is not a Lattice Aspect canvas file.'), { code: 'BAD_REQUEST', issues: parsed.error.issues.slice(0, 10).map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`) });
      return canvas().importData(parsed.data);
    }));
  },
};

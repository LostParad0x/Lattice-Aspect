import { markdownLinksBuildSchema } from '../../shared/schemas.js';
import { body, fail } from '../lib/http.js';
import { refreshVaultMap } from '../seed.js';
import type { ServerModule } from '../modules/registry.js';
import { FULL_GRAPH_LIMIT, cloudSample, edgeDetail, nodeDetail, overview as graphOverview, subgraph } from './graph-index.js';
import { buildProjectGraph } from './graphify-runner.js';
import { VAULT_WHO } from '../vault/types.js';

/**
 * The Graph module (upgrade plan 1.10, 2026-11-10; docs/MODULES.md): a project's code graph and the vault's link map.
 * It owns the routes below and one thing at start, the rebuild of the vault's link map (a read of every note). With
 * "modules": { "graph": false } neither runs: the routes say the module is off, the workspace lists no graphs and the
 * page hides the Graph panel. The graph store itself is still made, because Live Activity and Projects hold it; they
 * read nothing from it unless a request names a map.
 *
 * The routes are as they were in server/routes.ts.
 */
export const graphModule: ServerModule = {
  id: 'graph',

  start(ctx, { real }) {
    if (real) refreshVaultMap(ctx.graphs, ctx.vault);
  },

  routes(api, ctx) {
    const { store, config, vault, graphs } = ctx;
    /** Graphs the page can show (the old sample's fixture graph is left out). */
    const liveGraphs = () => graphs.listManifests().filter((m) => !m.sample);

    // ---------- graphs (the 3D map: a project's code graph, or the vault's link map) ----------
    api.get('/graphs', (c) => c.json(liveGraphs()));
    /** Whole graph, for small graphs only; large graphs are explored through overview/subgraph queries. */
    api.get('/graphs/:ns', (c) => {
      const ns = c.req.param('ns') ?? '';
      const b = graphs.load(ns);
      if (!b) return c.json({ error: 'Graph not found' }, 404);
      if (b.nodes.length > FULL_GRAPH_LIMIT) return c.json({ error: `Graph has ${b.nodes.length} nodes; use /overview and /subgraph`, code: 'GRAPH_TOO_LARGE' }, 400);
      c.header('Content-Type', 'application/json; charset=utf-8');
      return c.body(graphs.loadRaw(ns)!);
    });
    api.get('/graphs/:ns/overview', (c) => {
      const idx = graphs.index(c.req.param('ns') ?? '');
      if (!idx) return c.json({ error: 'Graph not found' }, 404);
      const live = graphs.listManifests().find((m) => m.namespace === idx.bundle.manifest.namespace);
      return c.json({ ...graphOverview(idx), manifest: live ?? idx.bundle.manifest });
    });
    api.get('/graphs/:ns/subgraph', (c) => {
      const idx = graphs.index(c.req.param('ns') ?? '');
      if (!idx) return c.json({ error: 'Graph not found' }, 404);
      const q = c.req.query();
      const num = (v: string | undefined) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? undefined : Number(v));
      return c.json(subgraph(idx, { community: num(q.community), focus: q.focus || undefined, depth: num(q.depth), q: q.q || undefined, limit: num(q.limit), relation: q.relation || undefined, includeInferred: q.inferred === '0' ? false : true }));
    });
    api.get('/graphs/:ns/cloud', (c) => {
      const idx = graphs.index(c.req.param('ns') ?? '');
      if (!idx) return c.json({ error: 'Graph not found' }, 404);
      const limit = Number(c.req.query('limit') ?? 5000);
      return c.json(cloudSample(idx, Number.isFinite(limit) ? limit : 5000));
    });
    api.get('/graphs/:ns/node/:id', (c) => {
      const idx = graphs.index(c.req.param('ns') ?? '');
      const d = idx ? nodeDetail(idx, c.req.param('id') ?? '') : undefined;
      return d ? c.json(d) : c.json({ error: 'Node not found' }, 404);
    });
    api.get('/graphs/:ns/edge/:id', (c) => {
      const idx = graphs.index(c.req.param('ns') ?? '');
      const d = idx ? edgeDetail(idx, c.req.param('id') ?? '') : undefined;
      return d ? c.json(d) : c.json({ error: 'Edge not found' }, 404);
    });
    /** Build or rebuild a project's code graph with Graphify's local AST path (no model calls). */
    api.post('/projects/:id/graphify', async (c) => {
      try {
        const project = store.state.projects.find((p) => p.id === c.req.param('id'));
        if (!project) throw Object.assign(new Error('Project not found'), { code: 'NOT_FOUND' });
        // Pause everything (upgrade plan 1.2): a build is a local process that can run for many minutes, so none starts
        // while the pause holds, and one that runs is listed in the pause's one answer
        const held = ctx.pause.holding();
        if (held) throw Object.assign(new Error(`${held} No code map was built.`), { code: 'PAUSED' });
        const done = ctx.pause.track({ title: `Code map of ${project.name} (Graphify)`, startedBy: 'You', detail: 'Built on this PC, without using any AI model.' });
        let res: Awaited<ReturnType<typeof buildProjectGraph>>;
        try { res = await buildProjectGraph(config, graphs, project); } finally { done(); }
        store.appendEvent({ type: 'graph.built', entityType: 'graph', entityId: res.manifest.namespace, projectId: project.id, actor: { kind: 'user', name: 'user' }, summary: `Code graph built with Graphify (AST only): ${res.manifest.nodeCount} nodes, ${res.manifest.edgeCount} edges` });
        return c.json(res, 201);
      } catch (err) {
        return fail(c, err);
      }
    });
    /** Rebuild the vault's link map (explicit Markdown links only; the vault is only read). */
    api.post('/graphs/markdown-links', async (c) => {
      try {
        const input = await body(c, markdownLinksBuildSchema);
        if (!vault.available) throw Object.assign(new Error('Your notes folder isn’t set up yet.'), { code: 'UNAVAILABLE' });
        // read through the vault service (upgrade plan 2.1), with whoever called the route
        const { bundle, warnings } = vault.markdownLinks(VAULT_WHO.request('/api/graphs/markdown-links', !!c.get('listener')?.door), { folder: input.folder, namespace: input.namespace, label: input.label });
        graphs.save(bundle);
        return c.json({ manifest: bundle.manifest, warnings: warnings.slice(0, 50) }, 201);
      } catch (err) {
        return fail(c, err);
      }
    });
  },
};

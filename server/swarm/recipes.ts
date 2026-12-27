import fs from 'node:fs';
import path from 'node:path';
import type { Hono } from 'hono';
import { body, coded, jsonRoute } from '../lib/http.js';
import { newId, nowIso } from '../lib/ids.js';
import { writeJsonAtomic } from '../store.js';
import { SWARM_RECIPE_ID_RE, SWARM_RECIPE_LIMITS, swarmRecipeInputSchema, type SwarmRecipe } from '../../shared/swarm-recipes.js';

/**
 * Saved Swarm recipes (2026-12-09, the Swarm redesign): `data/swarm/recipes.json`, written whole and durably like the
 * app's other small settings files (themes, workspaces). A recipe is a team, its roles and its ground rules; it holds no
 * credential and no grant. Saving, listing or deleting one starts, sends, grants or retargets nothing. The app's global
 * guard (the host guard and the page key on every change) covers both routes.
 */
interface RecipesFile { readonly version: 1; readonly recipes: SwarmRecipe[] }

export class SwarmRecipeStore {
  readonly file: string;
  private recipes: SwarmRecipe[];
  private newer = false;
  private unreadable = false;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'swarm', 'recipes.json');
    this.recipes = this.load();
  }

  private load(): SwarmRecipe[] {
    if (!fs.existsSync(this.file)) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<RecipesFile> | null;
      // a file from a newer build is read as far as this one understands it and never saved over
      if (typeof raw?.version === 'number' && raw.version > 1) this.newer = true;
      const list = Array.isArray(raw?.recipes) ? raw!.recipes : [];
      // a recipe this build cannot read is left out of the list, never rewritten into something else
      return list.filter((r): r is SwarmRecipe => Boolean(r && typeof r === 'object' && SWARM_RECIPE_ID_RE.test(String((r as SwarmRecipe).id)) && swarmRecipeInputSchema.safeParse(strip(r as SwarmRecipe)).success));
    } catch {
      // unreadable: listed as empty, and set aside (never overwritten) at the first save
      this.unreadable = true;
      return [];
    }
  }

  list(): readonly SwarmRecipe[] {
    return this.recipes;
  }

  save(input: unknown): SwarmRecipe {
    const parsed = swarmRecipeInputSchema.safeParse(input);
    if (!parsed.success) throw coded(`That recipe could not be saved: ${parsed.error.issues[0]?.message ?? 'it is not complete'}.`, 'BAD_REQUEST');
    if (this.recipes.length >= SWARM_RECIPE_LIMITS.recipes) throw coded(`You can keep up to ${SWARM_RECIPE_LIMITS.recipes} recipes. Delete one first.`, 'CONFLICT');
    const recipe: SwarmRecipe = { ...parsed.data, id: newId('rcp'), createdAt: nowIso() };
    this.write([recipe, ...this.recipes]);
    return recipe;
  }

  remove(id: string): boolean {
    if (!SWARM_RECIPE_ID_RE.test(id)) throw coded('Recipe not found', 'NOT_FOUND');
    const next = this.recipes.filter((r) => r.id !== id);
    if (next.length === this.recipes.length) throw coded('Recipe not found', 'NOT_FOUND');
    this.write(next);
    return true;
  }

  private write(next: SwarmRecipe[]): void {
    if (this.newer) throw coded('Your recipes were saved by a newer Lattice Aspect; this one does not change them.', 'READ_ONLY');
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    if (this.unreadable && fs.existsSync(this.file)) {
      fs.renameSync(this.file, `${this.file}.unreadable-${Date.now()}`);
      this.unreadable = false;
    }
    writeJsonAtomic(this.file, { version: 1, recipes: next } satisfies RecipesFile);
    this.recipes = next;
  }
}

function strip(r: SwarmRecipe): unknown {
  const { id: _id, createdAt: _at, ...rest } = r;
  return rest;
}

export function registerSwarmRecipeRoutes(api: Hono, store: SwarmRecipeStore): void {
  api.get('/swarm/recipes', jsonRoute(() => ({ recipes: store.list() })));
  api.post('/swarm/recipes', jsonRoute(async (c) => ({ recipe: store.save(await body(c, swarmRecipeInputSchema)), recipes: store.list() })));
  api.post('/swarm/recipes/:id/delete', jsonRoute((c) => {
    store.remove(c.req.param('id') ?? '');
    return { recipes: store.list() };
  }));
}

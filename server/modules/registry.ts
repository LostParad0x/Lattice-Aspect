import type { Context, Hono, MiddlewareHandler } from 'hono';
import type { AppContext } from '../app.js';
import type { VoiceOptions } from '../voice/service.js';
import { coded, type ErrWithCode } from '../lib/http.js';
import { moduleDef, moduleLabel, moduleOffText, moduleStates, type ModuleId, type ModuleOffReason, type ModuleState, type ModuleSwitches } from '../../shared/modules.js';

/**
 * The service's side of the optional modules (upgrade plan 1.10 and 5.2, 2026-11-10 and 11; docs/MODULES.md). A module
 * hands the registry what it starts and the routes it owns, and the services the core holds for it are made through
 * make(). The registry runs none of them for a module that is switched off. Its routes are then never registered: each
 * path it would have answered says the module is off, with how to turn it back on, and nothing behind them runs.
 *
 * The off answers are made from the module's own route list, not from a second list beside it: the registry runs the
 * module's `routes` against a stand-in that only notes each method and path. A route added to a module is therefore
 * covered the day it is written.
 *
 * A module whose `start`, or a service of which make() builds, throws is treated as off for this run and says why. The
 * core does not go down with it.
 */

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
const METHODS: readonly Method[] = ['get', 'post', 'put', 'patch', 'delete'];
type Handler = (c: Context) => Response | Promise<Response>;
/** What a module registers routes on: the service's /api router, or the registry's stand-in while the module is off.
 * `use` adds a middleware for the module's own paths; the stand-in drops it. */
export type ModuleApi = Record<Method, (path: string, handler: Handler) => unknown> & { use: (path: string, handler: MiddlewareHandler) => unknown };

export interface ModuleStartOptions {
  /** False in tests and stand-ins that seed nothing: no timer, no read at start. */
  real: boolean;
  voice?: VoiceOptions;
}

export interface ServerModule {
  id: ModuleId;
  /** Registers the module's routes under /api. Called once for each listener's app, only while the module is on; while
   * it is off it is called with a stand-in that registers nothing, so it must touch no service until a request comes. */
  routes(api: ModuleApi, ctx: AppContext): void;
  /** Starts what the module runs that the core does not hold: a timer, a read at start, a key it answers with. Called
   * once when the context is made, only while the module is on. */
  start?(ctx: AppContext, opts: ModuleStartOptions): void;
  /** Route-only module with no startup state that can be enabled live during a run (V8: Voice setup turning Voice talk on
   * without requiring a restart). While off its routes are gated and answer 404 MODULE_OFF identically to any off module. */
  liveEnable?: boolean;
}

let noting = 0;
/** True while the registry runs a module's routes against its stand-in to note their paths (a module that is off): a route
 * file reads nothing then, not even a key it would answer with (platform/mcp-inbox.ts gatewayOnly). */
export const notingRoutes = (): boolean => noting > 0;

export class ModuleRegistry {
  private readonly failed: Partial<Record<ModuleId, string>> = {};
  private readonly switches: Partial<ModuleSwitches>;
  private readonly why: Partial<Record<ModuleId, ModuleOffReason>>;

  constructor(switches: Partial<ModuleSwitches> | undefined, private readonly modules: readonly ServerModule[], why: Partial<Record<ModuleId, ModuleOffReason>> = {}) {
    this.switches = { ...(switches ?? {}) };
    this.why = { ...why };
  }

  /** Whether a module is running: not switched off, and it started. */
  on(id: ModuleId): boolean {
    return this.switches[id] !== false && this.failed[id] === undefined;
  }

  /** Turns a route-only `liveEnable` module on in the running service without a restart (refused when held off by env,
   * failed at start, or missing a required module). */
  enableLive(id: ModuleId): boolean {
    if (this.on(id)) return true;
    const m = this.modules.find((x) => x.id === id);
    if (!m?.liveEnable || this.failed[id] !== undefined || this.why[id] === 'env') return false;
    const def = moduleDef(id);
    if (def && def.needs.some((n) => !this.on(n))) return false;
    this.switches[id] = true;
    delete this.why[id];
    return true;
  }

  /**
   * Makes a service a module owns, only while the module is on: undefined while it is off, and undefined (the module
   * off for this run, with the reason kept) when making it throws. The core holds the result as an optional service.
   */
  make<T>(id: ModuleId, build: () => T): T | undefined {
    if (!this.on(id)) return undefined;
    try { return build(); }
    catch (error) { this.fail(id, error); return undefined; }
  }

  private fail(id: ModuleId, error: unknown): void {
    this.failed[id] = String((error as Error)?.message ?? error).slice(0, 300);
    console.warn(`[modules] ${moduleLabel(id)} did not start and is off for this run: ${this.failed[id]}`);
  }

  /** Starts each module that is on. One that throws is off for this run, with its reason kept for states(). */
  start(ctx: AppContext, opts: ModuleStartOptions): void {
    for (const m of this.modules) {
      if (!this.on(m.id) || !m.start) continue;
      try { m.start(ctx, opts); }
      catch (error) { this.fail(m.id, error); }
    }
  }

  /** Registers each module's routes on a listener's /api router: the real ones while it is on, gated routes for a
   * `liveEnable` module so it can turn on without a restart, and the off answer otherwise. */
  mount(api: Hono, ctx: AppContext): void {
    for (const m of this.modules) {
      if (this.on(m.id)) { m.routes(api as unknown as ModuleApi, ctx); continue; }
      if (m.liveEnable && !this.failed[m.id] && this.why[m.id] !== 'env') {
        const gated = {
          ...Object.fromEntries(METHODS.map((method) => [method, (path: string, handler: Handler) => api.on(method.toUpperCase(), path, (c) => (this.on(m.id) ? handler(c) : this.offAnswer(m.id)(c)))])),
          use: (path: string, handler: MiddlewareHandler) => api.use(path, (c, next) => (this.on(m.id) ? handler(c, next) : next())),
        } as unknown as ModuleApi;
        m.routes(gated, ctx);
        continue;
      }
      for (const { method, path } of this.owned(m, ctx)) api.on(method.toUpperCase(), path, this.offAnswer(m.id));
    }
  }

  /** The method and path of every route a module registers, read from its own `routes`. */
  owned(m: ServerModule, ctx: AppContext): Array<{ method: Method; path: string }> {
    const noted: Array<{ method: Method; path: string }> = [];
    const standIn = { ...Object.fromEntries(METHODS.map((method) => [method, (path: string) => { noted.push({ method, path }); }])), use: () => undefined } as unknown as ModuleApi;
    noting++;
    try { m.routes(standIn, ctx); } finally { noting--; }
    return noted;
  }

  /** The error a caller outside a module throws when what it was asked needs that module (a Local agent, a voice action
   * from the gateway): the same words as the module's own routes, coded MODULE_OFF (404). */
  offError(id: ModuleId): ErrWithCode {
    const failed = this.failed[id];
    return failed === undefined ? coded(moduleOffText(id, this.why[id]), 'MODULE_OFF') : coded(`${moduleLabel(id)} did not start, so it is off until Lattice Aspect is restarted: ${failed}`, 'UNAVAILABLE');
  }

  private offAnswer(id: ModuleId): Handler {
    return (c) => {
      const failed = this.failed[id];
      return failed === undefined
        ? c.json({ error: moduleOffText(id, this.why[id]), code: 'MODULE_OFF', module: id }, 404)
        : c.json({ error: `${moduleLabel(id)} did not start, so it is off until Lattice Aspect is restarted: ${failed}`, code: 'MODULE_OFF', module: id }, 503);
    };
  }

  /** Why a module that is switched on did not start this run, or undefined (Settings › Modules, the Modules health check). */
  failure(id: ModuleId): string | undefined {
    return this.failed[id];
  }

  /** Every module's state, for GET /api/health and the page's filter. */
  states(): ModuleState[] {
    return moduleStates(this.switches, this.failed, this.why);
  }
}

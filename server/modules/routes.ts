import type { Context, Hono } from 'hono';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { trustedOrigin } from '../app.js';
import { readConfigFile, readsAsNewInstall, writeConfigChange } from '../config/file.js';
import { body, coded, fail } from '../lib/http.js';
import { ownerLabel } from '../lib/owner.js';
import { sameKey } from '../lib/page-key.js';
import { deviceActor } from '../remote/devices.js';
import { MODULE_IDS, MODULE_RESTART, MODULES, dependents, isModuleId, moduleLabel, resolveModules, type ModuleChange, type ModuleId, type ModuleSettingsReport } from '../../shared/modules.js';

/**
 * Settings › Modules (upgrade plan 5.2, 2026-11-11; docs/MODULES.md):
 *   GET  /api/modules        every module: what it does, what turning it off stops, whether it runs now, whether it will
 *                            at the next start (data/config.json and AGENTIC_OS_MODULES_OFF), what it needs and uses.
 *   POST /api/modules/:id    { on }: saves "modules": { "<id>": on } in data/config.json for the next start, through the
 *                            config writer (the file it replaces is kept beside it; a file that is not JSON, or one from a
 *                            newer build, is never rewritten). Turning one off turns off the modules that need it too, and
 *                            says so; turning one on while a module it needs is off is refused with the reason. A change
 *                            is the owner's: the page key, the app's own Origin and this start's approval token. Through
 *                            the remote door, the door and the gateway are turned on only on the PC.
 * Nothing switches at once: routes and background work are set up when the service starts, so every answer says whether
 * a restart is needed.
 */
const switchSchema = z.object({ on: z.boolean() }).strict();
const envNames = (): Set<string> => {
  const raw = (process.env.AGENTIC_OS_MODULES_OFF ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return new Set(raw.some((s) => s.toLowerCase() === 'all') ? MODULE_IDS : raw);
};

/** What the next start will run, read from data/config.json as it is on disk now, with the environment of this run. */
function nextStart(ctx: AppContext) {
  const read = readConfigFile(ctx.config.dataDir);
  return { read, ...resolveModules(read.config.modules, process.env.AGENTIC_OS_MODULES_OFF, { newInstall: readsAsNewInstall(read), defaults: process.env.AGENTIC_OS_MODULE_DEFAULTS }) };
}

export function moduleReport(ctx: AppContext, viaDoor = false): ModuleSettingsReport {
  const now = ctx.modules.states(), next = nextStart(ctx), forced = envNames();
  const modules = MODULES.map((m) => {
    const state = now.find((s) => s.id === m.id)!;
    return { ...state, about: m.about, offStops: m.offStops, next: next.modules[m.id], ...(next.modules[m.id] ? {} : { nextWhy: next.why[m.id] ?? 'file' }), ...(forced.has(m.id) ? { forcedOff: true } : {}), ...((f) => (f ? { failed: f } : {}))(ctx.modules.failure(m.id)), newInstall: m.newInstall, ...(m.newInstallNote ? { newInstallNote: m.newInstallNote } : {}), needs: [...m.needs], uses: m.uses.map((u) => ({ ...u })) };
  });
  // a module that did not start changed nothing: it is said as its own line, not as a change waiting for a restart
  return { modules, restartNeeded: modules.some((m) => !m.failed && m.on !== m.next), viaDoor };
}

export function planModuleSwitch(ctx: AppContext, id: ModuleId, on: boolean, door: boolean) {
  const label = moduleLabel(id);
  if (on && door && (id === 'remote' || id === 'mcp-gateway')) throw coded(`${label} is turned on only in Lattice Aspect on the PC.`, 'FORBIDDEN');
  if (on && envNames().has(id)) throw coded(`${label} is switched off for every run by AGENTIC_OS_MODULES_OFF, so this switch cannot turn it on. Remove it from that variable and restart Lattice Aspect.`, 'CONFLICT');
  const before = nextStart(ctx);
  if (on) {
    const missing = MODULES.find((m) => m.id === id)!.needs.filter((n) => !before.modules[n]);
    if (missing.length) throw coded(`${label} needs ${missing.map(moduleLabel).join(' and ')}, which ${missing.length === 1 ? 'is' : 'are'} off. Turn ${missing.length === 1 ? 'it' : 'them'} on first.`, 'CONFLICT');
  }
  // the modules that need this one go off with it, said in the answer; those already off stay as they are
  const alsoOff: ModuleId[] = on ? [] : dependents(id).filter((d) => before.modules[d]);
  return { label, alsoOff, next: before.modules[id] };
}

export function saveModuleSwitch(ctx: AppContext, id: ModuleId, on: boolean, door: boolean, actor = ownerLabel()): ModuleChange {
  const { label, alsoOff } = planModuleSwitch(ctx, id, on, door);
  try {
    writeConfigChange(ctx.config.dataDir, 'modules', (raw) => {
      const kept = raw.modules && typeof raw.modules === 'object' && !Array.isArray(raw.modules) ? (raw.modules as Record<string, unknown>) : {};
      raw.modules = { ...kept, [id]: on, ...Object.fromEntries(alsoOff.map((d) => [d, false])) };
    });
  } catch (error) {
    throw coded((error as Error).message, (error as { code?: string }).code ?? 'CONFLICT');
  }
  ctx.store.appendEvent({ type: `module.${on ? 'on' : 'off'}`, entityType: 'preference', entityId: `module:${id}`, actor: { kind: 'user', name: actor }, summary: `${label} switched ${on ? 'on' : 'off'} for the next start${alsoOff.length ? `, with ${alsoOff.map(moduleLabel).join(' and ')}, which need${alsoOff.length === 1 ? 's' : ''} it` : ''}.`, payload: { module: id, on, alsoOff } });
  const report = moduleReport(ctx, door), row = report.modules.find((m) => m.id === id)!;
  const now = row.on === on && alsoOff.every((d) => !report.modules.find((m) => m.id === d)!.on);
  const goes = alsoOff.length ? ` ${alsoOff.map(moduleLabel).join(' and ')} ${alsoOff.length === 1 ? 'needs' : 'need'} it, so ${alsoOff.length === 1 ? 'it goes' : 'they go'} off too.` : '';
  const message = now
    ? `Saved: ${label} is ${on ? 'on' : 'off'} now and stays so; no restart is needed.${goes}`
    : `Saved: ${label} will be ${on ? 'on' : 'off'} from the next start.${goes} ${MODULE_RESTART}`;
  return { ...report, changed: id, on, alsoOff, message };
}

export function registerModuleRoutes(api: Hono, ctx: AppContext): void {
  const wrap = (fn: (c: Context) => unknown, mutate = false) => async (c: Context) => {
    try {
      if (mutate && (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken))) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
      return c.json(await fn(c));
    } catch (error) {
      return fail(c, error);
    }
  };

  api.get('/modules', wrap((c) => moduleReport(ctx, !!c.get('listener')?.door)));
  api.post('/modules/:id', wrap(async (c): Promise<ModuleChange> => {
    const id = c.req.param('id') ?? '';
    if (!isModuleId(id)) throw coded('There is no module with that name.', 'NOT_FOUND');
    const { on } = await body(c, switchSchema);
    const device = c.get('listener')?.device;
    return saveModuleSwitch(ctx, id, on, !!c.get('listener')?.door, device ? deviceActor({ name: device.name }).name : ownerLabel());
  }, true));
}

import type { Context, Hono } from 'hono';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { body, coded, jsonRoute } from '../lib/http.js';
import { clientProfileOf } from '../lib/client-profile.js';
import { REVISION_ID_RE, THEME_FILE_MAX_BYTES, THEME_ID_RE, type ThemeScope } from '../../shared/themes.js';
import { WS_ID_RE } from '../../shared/workspaces.js';
import { THEME_OP_ID_RE } from './store.js';

/**
 * Theme Studio's routes (2026-11-20; store.ts, shared/themes.ts). Every body is strict: a key the route does not know (a
 * `profile`, say) is refused, never ignored, so the profile a client choice is saved for is always the one the service
 * derived (lib/client-profile.ts). The app's global guard (the host guard, the page key on the local listener, a paired
 * device through the remote door) covers every route here; nothing here sends, starts or opens anything. A change answers
 * with what it made and the fresh library under `state`, so the page needs no second read.
 */
const ref = z.object({ themeId: z.string().regex(THEME_ID_RE), revision: z.string().regex(REVISION_ID_RE) }).strict();
const binding = z.union([z.object({ mode: z.literal('fixed'), ref }).strict(), z.object({ mode: z.literal('system'), dark: ref, light: ref }).strict()]);
const opId = z.string().regex(THEME_OP_ID_RE).optional();
const rev = z.number().int().min(0);
// the texts are cleaned and bounded by the store (shared/themes.ts cleanThemeName, cleanThemeText); these only cap the size
const text = z.string().max(2000);
const scopeFields = { scope: z.enum(['app', 'workspace', 'client']), workspaceId: z.string().regex(WS_ID_RE).optional() };

const createSchema = z.object({ name: text, description: text.optional(), author: text.optional(), appearance: z.unknown(), base: ref.optional(), opId }).strict();
const saveSchema = z.object({ baseRev: rev, appearance: z.unknown(), name: text.optional(), description: text.optional(), opId }).strict();
const patchSchema = z.object({ baseRev: rev, name: text.optional(), description: text.optional(), favorite: z.boolean().optional() }).strict();
const removeSchema = z.object({ replacement: z.union([ref, z.literal('inherit')]).optional(), opId }).strict();
const assignSchema = z.object({ ...scopeFields, binding: binding.nullable(), baseRev: rev, opId }).strict();
const saveAndApplySchema = z.object({
  themeId: z.string().regex(THEME_ID_RE).optional(), baseRev: rev.optional(), name: text.optional(), description: text.optional(), appearance: z.unknown(), base: ref.optional(),
  ...scopeFields, follow: z.object({ side: z.enum(['dark', 'light']) }).strict().optional(), assignmentsRev: rev, opId,
}).strict();
const importSchema = z.object({ text: z.string(), replace: z.object({ themeId: z.string().regex(THEME_ID_RE), baseRev: rev }).strict().optional(), opId }).strict();
const legacySchema = z.object({ identity: z.string().max(32).optional(), frame: z.string().max(8).optional() }).strict();
/** An import request larger than this is refused before its body is read: the file's own limit, escaped as JSON, and room for the rest. */
const IMPORT_BODY_MAX = THEME_FILE_MAX_BYTES * 2 + 4096;

export function registerThemeRoutes(api: Hono, ctx: AppContext): void {
  const { themes } = ctx;
  const wrap = jsonRoute;
  const profileOf = (c: Context) => clientProfileOf(c, ctx);
  const state = (c: Context) => themes.payload(profileOf(c));
  const themeId = (c: Context) => {
    const id = c.req.param('id');
    if (!id || !THEME_ID_RE.test(id)) throw coded('Invalid theme id', 'BAD_REQUEST');
    return id;
  };
  /** The scope a body names. A workspace must exist; a client is always the requesting one. */
  const scopeOf = (input: { scope: 'app' | 'workspace' | 'client'; workspaceId?: string }): ThemeScope => {
    if (input.scope !== 'workspace') {
      if (input.workspaceId !== undefined) throw coded('Only a workspace choice names a workspace.', 'BAD_REQUEST');
      return { scope: input.scope };
    }
    if (!input.workspaceId) throw coded('Which workspace?', 'BAD_REQUEST');
    if (!ctx.workspaces.get(input.workspaceId)) throw coded('Workspace not found', 'NOT_FOUND');
    return { scope: 'workspace', workspaceId: input.workspaceId };
  };

  api.get('/themes', wrap((c) => state(c)));
  api.post('/themes', wrap(async (c) => ({ theme: themes.create(await body(c, createSchema)), state: state(c) })));
  // the fixed paths first: they would otherwise match /themes/:id
  api.put('/themes/assignments', wrap(async (c) => {
    const input = await body(c, assignSchema);
    const assignments = themes.assign(scopeOf(input), input.binding, { profile: profileOf(c), baseRev: input.baseRev, ...(input.opId ? { opId: input.opId } : {}) });
    return { assignments, state: state(c) };
  }));
  api.post('/themes/save-and-apply', wrap(async (c) => {
    const { scope, workspaceId, ...input } = await body(c, saveAndApplySchema);
    const out = themes.saveAndApply({ ...input, scope: scopeOf({ scope, ...(workspaceId !== undefined ? { workspaceId } : {}) }) }, profileOf(c));
    return { ...out, state: state(c) };
  }));
  api.post('/themes/import', wrap(async (c) => {
    if (Number(c.req.header('content-length') ?? 0) > IMPORT_BODY_MAX) throw coded(`A theme file is at most ${THEME_FILE_MAX_BYTES / 1024} KB. Nothing was imported.`, 'TOO_LARGE');
    const input = await body(c, importSchema);
    return { theme: themes.importTheme(input.text, { ...(input.replace ? { replace: input.replace } : {}), ...(input.opId ? { opId: input.opId } : {}) }), state: state(c) };
  }));
  api.post('/themes/legacy', wrap(async (c) => {
    const input = await body(c, legacySchema);
    return { ...themes.migrateLegacy(profileOf(c), input), state: state(c) };
  }));
  api.get('/themes/:id/export', wrap((c) => {
    const revision = c.req.query('revision');
    if (revision !== undefined && !REVISION_ID_RE.test(revision)) throw coded('Invalid revision', 'BAD_REQUEST');
    return themes.exportTheme(themeId(c), revision);
  }));
  api.put('/themes/:id', wrap(async (c) => {
    const id = themeId(c);
    return { theme: themes.saveRevision(id, await body(c, saveSchema)), state: state(c) };
  }));
  api.patch('/themes/:id', wrap(async (c) => {
    const id = themeId(c);
    return { theme: themes.patch(id, await body(c, patchSchema)), state: state(c) };
  }));
  api.delete('/themes/:id', wrap(async (c) => {
    const id = themeId(c);
    return { ...themes.remove(id, await body(c, removeSchema)), state: state(c) };
  }));
}

import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import { connectionBy, connectionsWrap } from '../connections/routes.js';
import { runtimeDetector } from '../agents/managed/runtime-detection.js';
import { createFromShape, oneAtATime } from '../starters/routes.js';
import { starterCreateSchema } from '../../shared/starters.js';
import { SHARE_LIMITS, loadShare, type ShareFile } from '../../shared/share.js';
import { exportSkills, exportTeam, exportWorkspace } from './export.js';
import { personalValuesOf } from './personal.js';
import { checkShare, importSkills, importWorkspace, installedRuntimes } from './import.js';

/**
 * Share a setup (upgrade plan, addition D; shared/share.ts has the format, server/share/* the rest):
 *   GET  /api/share/export?kind=team&id=…        a team's shape as a file, with what was left out and what it will make
 *   GET  /api/share/export?kind=workspace&id=…   a workspace's arrangement
 *   GET  /api/share/export?kind=skills&ids=a,b   skills by their Connections ids
 *        (&draft=1 carries a team conversation's unsent message, only on the person's tick). Each answer holds the file
 *        and every text in it (shown); the page saves exactly that file, so what is saved is what was shown. A read.
 *   POST /api/share/check      { file }   what importing it will make, in plain words; a read: nothing is made
 *   POST /api/share/team       { file, key, name, folder, trust, members, objective?, firstMessage? }   the team, through the
 *                              starters' creation path, with the objective and first message as the person left them
 *   POST /api/share/workspace  { file }   the workspace, through the workspaces' own import
 *   POST /api/share/skills     { file }   the skills, into Connections, off and in no tool's folder
 * Every route holds the page key (the app's guard on every route); each that makes something also needs the app's own
 * Origin and this start's approval token, as every confirmation. A file is read by loadShare on every request that uses
 * it (the page's copy is never trusted), at most 2 MB, and nothing in it runs.
 */
const fileOnly = z.object({ file: z.unknown() }).strict();
// the objective and first message as the person left them in the dialog (shown there word for word, editable)
const teamSchema = starterCreateSchema.omit({ starter: true }).extend({ file: z.unknown(), objective: z.string().max(1000).optional(), firstMessage: z.string().max(4000).optional() }).strict();
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

/** The file a request carries, read as the importer reads it, of the kind the route makes. */
function read<K extends ShareFile['kind']>(raw: unknown, kind?: K): Extract<ShareFile, { kind: K }> {
  let size = 0;
  try { size = JSON.stringify(raw)?.length ?? 0; } catch { throw coded('That is not a shared Lattice Aspect setup.', 'BAD_REQUEST'); }
  const loaded = loadShare(raw, size);
  if (!loaded.file) throw coded(`${kind ? 'Nothing was made.' : 'This file cannot be imported.'} ${loaded.problems.slice(0, 8).join(' ')}`.replace(/ Nothing was made\.$/, ''), 'BAD_REQUEST', { issues: loaded.problems.slice(0, 20) });
  if (kind && loaded.file.kind !== kind) throw coded(`This file holds ${loaded.file.kind === 'team' ? 'a team' : loaded.file.kind === 'workspace' ? 'a workspace' : 'skills'}, not what this asked to make. Nothing was made.`, 'BAD_REQUEST');
  return loaded.file as Extract<ShareFile, { kind: K }>;
}

export function registerShareRoutes(api: Hono, ctx: AppContext): void {
  api.use('/share/*', bodyLimit({ maxSize: SHARE_LIMITS.bytes + 64 * 1024, onError: (c) => c.json({ error: `A shared file is at most ${SHARE_LIMITS.bytes / 1024 / 1024} MB. Nothing was made.`, code: 'TOO_LARGE' }, 413) }));
  const wrap = connectionsWrap(ctx);
  api.get('/share/export', async (c: Context) => {
    try {
      const kind = c.req.query('kind'), id = c.req.query('id') ?? '';
      const values = personalValuesOf(ctx);
      const idOf = () => { if (!ID_RE.test(id)) throw coded('Name what to export.', 'BAD_REQUEST'); return id; };
      const out = kind === 'team' ? await exportTeam(ctx, idOf(), values, { includeDraft: c.req.query('draft') === '1' })
        : kind === 'workspace' ? await exportWorkspace(ctx, idOf(), values)
        : kind === 'skills' ? await exportSkills(ctx,(c.req.query('ids') ?? '').split(',').map((s) => s.trim()).filter((s) => /^skill:[A-Za-z0-9:._@ -]{1,190}$/.test(s)).slice(0, SHARE_LIMITS.skills + 1), values)
        : (() => { throw coded('Export a team, a workspace or skills.', 'BAD_REQUEST'); })();
      c.header('cache-control', 'no-store');
      return c.json(out);
    } catch (err) {
      return fail(c, err);
    }
  });
  api.post('/share/check', wrap(async (c) => checkShare(ctx, read((await body(c, fileOnly)).file), installedRuntimes(runtimeDetector(ctx).lastKnown()))));
  api.post('/share/team', wrap(async (c) => {
    const input = await body(c, teamSchema);
    const file = read(input.file, 'team');
    const { file: _file, objective, firstMessage, ...shape } = input;
    return oneAtATime(ctx, () => createFromShape(ctx, file.team, shape, { from: 'shared', label: file.name, ...(objective !== undefined ? { objective } : {}), ...(firstMessage !== undefined ? { firstMessage } : {}) }));
  }, true));
  api.post('/share/workspace', wrap(async (c) => importWorkspace(ctx, read((await body(c, fileOnly)).file, 'workspace')), true));
  api.post('/share/skills', wrap(async (c) => importSkills(ctx, read((await body(c, fileOnly)).file, 'skills'), connectionBy(c)), true));
}

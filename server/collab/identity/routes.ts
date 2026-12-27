import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppContext } from '../../app.js';
import { trustedOrigin } from '../../app.js';
import { body, coded, fail } from '../../lib/http.js';
import { sameKey } from '../../lib/page-key.js';
import {
  IDENTITY_BACKUP_MAX_BYTES, IDENTITY_BODY_MAX,
  identityAuthoriseSchema, identityBackupSchema, identityCreateSchema, identityFloorPreviewSchema, identityFreshSchema, identityImportPreviewSchema, identityImportSchema,
  identityLockSchema, identityPrepareDeviceSchema, identityProfileSchema, identityRaiseFloorSchema, identityRecoverDeviceSchema, identityRestoreSchema, identityRevokeSchema,
} from '../../../shared/collab/identity-api.js';
import { confirmFloorRaise } from '../binding/service-side.js';
import { IdentityError, type IdentityService } from './service.js';

/**
 * The identity routes of Shared projects (package 1D), registered by the collaboration module (collab/routes.ts) and so
 * only while it is on; off, every one answers 404 MODULE_OFF (modules/registry.ts).
 *
 *   GET  /api/collab/identity                    the state (none, pending, ready, unreadable, partial, blocked, held), public
 *                                                ids, labels, the recovery choices, the files that failed (paths relative to
 *                                                the data folder) and the retired identities. Never a key.
 *   GET  /api/collab/identity/devices            this person's devices known here, each authorised, revoked or expired
 *   POST /api/collab/identity/create             a new person on this device (only when nothing is set up)
 *   POST /api/collab/identity/prepare-device     this installation as another device of a person set up elsewhere
 *   POST /api/collab/identity/fresh              a new person replaces the one here (confirm when it works)
 *   POST /api/collab/identity/restore            the person key from a backup file and passphrase, with a new device key
 *   POST /api/collab/identity/recover-device     a new device key, when the person key is readable and the device's is not
 *   POST /api/collab/identity/profile            the labels: display name, avatar reference, this device's label
 *   POST /api/collab/identity/backup             the encrypted backup file, as a download
 *   POST /api/collab/identity/devices/authorise  another installation's device code in, a delegation code out
 *   POST /api/collab/identity/devices/import/preview  who issued a delegation code, with their comparison code; keeps nothing
 *   POST /api/collab/identity/devices/import     the code again with the person the preview showed: kept only if they match
 *   POST /api/collab/identity/devices/revoke     a signed revocation of another device of this person
 *   POST /api/collab/identity/lock               drops the keys held in memory; the next use reads them again
 *   POST /api/collab/identity/raise-floor/preview  what a re-issue above a host's person-signed floor would do: the floor,
 *                                                whether it is already met, the devices that would lose access and the
 *                                                confirm; keeps nothing (second fix pass)
 *   POST /api/collab/identity/raise-floor        the person confirms that re-issue with the preview's confirm (2D)
 *
 * The floor preview reads only, but it takes a statement in its body, so it is a POST like the import preview, and like
 * it needs the approval token: every identity POST does, and the page holds the token.
 *
 * Every POST is the owner's own act: besides the page key (checked for every change before any route runs), it needs
 * this start's approval token and the app's own Origin, checked before the body is read. No body above 128 KiB is read
 * at all (413); below it, bodies are bounded zod schemas (shared/collab/identity-api.ts). Fresh, restore, prepare-device
 * and recover-device need `confirm` naming the person and device the page showed (service.ts confirmReplace). A passing
 * failure (Windows did not answer, a file held open) is answered 503 BUSY and changes nothing.
 *
 * The remote door follows the Hermes key (voice/service.ts saveHermesKey: a secret "can only be set on the PC") and the
 * remote and gateway switches (modules/routes.ts: what widens access is turned on only on the PC). So everything that
 * makes, replaces or exports a private key, takes the backup passphrase, or authorises a device for this identity is
 * refused through the door. A paired device may read the state and the devices, change the labels, revoke a device (it
 * takes access away, as a lost laptop needs at once) and lock the keys.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';

/** The routes a paired device may use through the remote door; every other identity change happens only on the PC. */
export const IDENTITY_DOOR_ALLOWED: ReadonlySet<string> = new Set(['/collab/identity/profile', '/collab/identity/devices/revoke', '/collab/identity/lock']);

/** An identity refusal goes out with its own code and status; anything else as every route answers (lib/http.ts fail). */
function answer(c: Context, error: unknown) {
  if (error instanceof IdentityError) return c.json({ error: error.message, code: error.code }, error.status);
  return fail(c, error);
}

function decodeBackupFile(text: string): Uint8Array {
  const bytes = new Uint8Array(Buffer.from(text, 'base64'));
  if (bytes.byteLength === 0 || bytes.byteLength > IDENTITY_BACKUP_MAX_BYTES) throw new IdentityError('That file is not a Lattice Aspect identity backup.', 'NOT_A_BACKUP');
  return bytes;
}

export function registerIdentityRoutes(api: Hono, ctx: AppContext): void {
  const service = (): IdentityService => {
    if (!ctx.collab) throw ctx.modules.offError('collaboration');
    return ctx.collab.identity;
  };
  const read = (fn: (s: IdentityService) => unknown) => async (c: Context) => {
    try {
      return c.json(await fn(service()));
    } catch (error) {
      return answer(c, error);
    }
  };
  const change = (route: string, fn: (s: IdentityService, c: Context) => unknown) => async (c: Context) => {
    try {
      const s = service();
      if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded(APPROVAL_TEXT, 'FORBIDDEN');
      if (c.get('listener')?.door && !IDENTITY_DOOR_ALLOWED.has(route)) throw coded('Your Shared projects identity is set up, restored, backed up and given to new devices only in Lattice Aspect on the PC.', 'FORBIDDEN');
      const out = await fn(s, c);
      return out instanceof Response ? out : c.json(out);
    } catch (error) {
      return answer(c, error);
    }
  };
  const post = (route: string, fn: (s: IdentityService, c: Context) => unknown) => api.post(route, change(route, fn));

  // nothing larger than a delegation code or a backup file, with room to spare, is read at all
  api.use('/collab/identity/*', bodyLimit({ maxSize: IDENTITY_BODY_MAX, onError: (c) => c.json({ error: `An identity request is at most ${IDENTITY_BODY_MAX / 1024} KiB. Nothing was read.`, code: 'TOO_LARGE' }, 413) }));

  api.get('/collab/identity', read((s) => s.status()));
  api.get('/collab/identity/devices', read((s) => s.devices()));

  post('/collab/identity/create', async (s, c) => s.create(await body(c, identityCreateSchema)));
  post('/collab/identity/prepare-device', async (s, c) => s.prepareDevice(await body(c, identityPrepareDeviceSchema)));
  post('/collab/identity/fresh', async (s, c) => s.fresh(await body(c, identityFreshSchema)));
  post('/collab/identity/restore', async (s, c) => {
    const input = await body(c, identityRestoreSchema);
    return s.restore({ ...input, file: decodeBackupFile(input.file) });
  });
  post('/collab/identity/recover-device', async (s, c) => s.recoverDevice(await body(c, identityRecoverDeviceSchema)));
  post('/collab/identity/profile', async (s, c) => s.profile(await body(c, identityProfileSchema)));
  post('/collab/identity/backup', async (s, c) => {
    const { passphrase } = await body(c, identityBackupSchema);
    const out = await s.backup(passphrase);
    c.header('Content-Type', 'application/octet-stream');
    c.header('Content-Disposition', `attachment; filename="${out.fileName}"`);
    c.header('Content-Length', String(out.bytes.byteLength));
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.body(new Uint8Array(out.bytes));
  });
  post('/collab/identity/devices/authorise', async (s, c) => s.authorise(await body(c, identityAuthoriseSchema)));
  post('/collab/identity/devices/import/preview', async (s, c) => s.previewDelegation(await body(c, identityImportPreviewSchema)));
  post('/collab/identity/devices/import', async (s, c) => s.importDelegation(await body(c, identityImportSchema)));
  post('/collab/identity/devices/revoke', async (s, c) => s.revoke(await body(c, identityRevokeSchema)));
  // second fix pass: step one, what a re-issue above a host's signed floor would do, for the page to show; changes nothing
  post('/collab/identity/raise-floor/preview', async (s, c) => s.checkFloor((await body(c, identityFloorPreviewSchema)).statement));
  // package 2D's fix pass: step two, the person's confirmation of that re-issue (the preview's confirm, digest included);
  // the engine gets the new delegation at once when it runs, or with its next identity
  post('/collab/identity/raise-floor', async (s, c) => confirmFloorRaise(s, ctx.collab?.supervisor ?? null, await body(c, identityRaiseFloorSchema)));
  post('/collab/identity/lock', async (s, c) => {
    await body(c, identityLockSchema);
    await s.lock();
    return { ok: true };
  });
}

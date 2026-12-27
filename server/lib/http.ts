import type { Context } from 'hono';
import type { z } from 'zod/v3';

/** Shared by every route module: an error's code becomes its HTTP status, and request bodies are validated. */
export type ErrWithCode = Error & { code?: string; proposal?: unknown; issues?: string[]; current?: unknown; uses?: unknown };

export function statusFor(code?: string): 400 | 403 | 404 | 409 | 410 | 413 | 429 | 500 | 501 | 503 {
  switch (code) {
    case 'NOT_FOUND':
    case 'MODULE_OFF': // upgrade plan 5.2: the module this needs is switched off on this install (modules/registry.ts)
      return 404;
    case 'GONE':
      return 410;
    case 'RATE_LIMITED':
      return 429;
    case 'BAD_REQUEST':
    case 'PATH_OUT_OF_SCOPE':
      return 400;
    case 'CONFIRM_REQUIRED':
    case 'EXTERNAL_WRITERS':
    case 'STALE':
    case 'NOT_APPROVED':
    case 'CONFLICT':
    case 'UNKNOWN':
    case 'PROVIDER_REFUSED':
    case 'PAUSED': // Pause everything (upgrade plan 1.2): the owner holds new work; nothing was sent or started
    case 'IN_USE': // Theme Studio (2026-11-20): a theme still assigned somewhere is not removed without a replacement
    case 'ANSWERED': // a component another reply already closed (2026-11-25, docs/COMPONENTS.md); its current view rides along
      return 409;
    case 'TOO_LARGE':
      return 413;
    case 'UNSUPPORTED':
      return 501;
    case 'FORBIDDEN':
    case 'READ_ONLY':
    case 'TURNED_OFF': // upgrade plan 4b.5: an external assistant's level does not cover the call; nothing was done
      return 403;
    case 'UNAVAILABLE':
    case 'EVIDENCE_UNAVAILABLE':
      return 503;
    default:
      return 500;
  }
}

export function fail(c: Context, err: unknown) {
  const e = err as ErrWithCode;
  const status = statusFor(e.code);
  if (status === 500) console.error('[api]', e);
  return c.json({ error: e.message ?? String(err), code: e.code, issues: e.issues, proposal: e.proposal, current: e.current, uses: e.uses }, status);
}

/** A route handler whose result (or a Response) is sent as JSON, and whose coded error becomes its status (fail). */
export const jsonRoute = (fn: (c: Context) => unknown) => async (c: Context) => {
  try {
    const out = await fn(c);
    return out instanceof Response ? out : c.json(out ?? { ok: true });
  } catch (err) {
    return fail(c, err);
  }
};

export async function body<S extends z.ZodTypeAny>(c: Context, schema: S): Promise<z.output<S>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw Object.assign(new Error('Request body must be JSON'), { code: 'BAD_REQUEST' });
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw Object.assign(new Error('Validation failed'), { code: 'BAD_REQUEST', issues: parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`) });
  }
  return parsed.data;
}

/** An error with a code the route layer maps to a status. */
export function coded(message: string, code: string, extra: Partial<ErrWithCode> = {}): ErrWithCode {
  return Object.assign(new Error(message), { code, ...extra });
}

import type { CollabApiCode, CollabErrorBody } from '../../../shared/collab/api.js';

/** The app's own codes a Shared projects route may also answer with (lib/http.ts statusFor knows them). */
type AppCode = 'FORBIDDEN' | 'BAD_REQUEST' | 'TOO_LARGE' | 'MODULE_OFF';

/**
 * A Shared projects route's refusal, with its own status: lib/http.ts statusFor maps codes it does not know to 500 and logs
 * them, and these are states the page shows ("set up your identity first", "unlock"), never faults (as the identity
 * routes answer IdentityError). The message is a sentence for a person and never quotes what was pasted or any secret.
 */
export class CollabRouteError extends Error {
  readonly code: CollabApiCode | AppCode;
  readonly status: 400 | 403 | 404 | 409 | 410 | 413 | 429 | 502 | 503 | 504;
  /** What the page needs beside the sentence to act on the refusal: the devices a forget strands, what an in-doubt request left. */
  readonly extra: Pick<CollabErrorBody, 'devices' | 'inDoubt' | 'invitationId' | 'otherMembers' | 'projectId'>;
  constructor(message: string, code: CollabApiCode | AppCode, status: CollabRouteError['status'], extra: Pick<CollabErrorBody, 'devices' | 'inDoubt' | 'invitationId' | 'otherMembers' | 'projectId'> = {}) {
    super(message);
    this.name = 'CollabRouteError';
    this.code = code;
    this.status = status;
    this.extra = extra;
  }

  /** The route's answer body (shared/collab/api.ts CollabErrorBody). */
  body(): CollabErrorBody {
    return { error: this.message, code: this.code, ...this.extra };
  }
}

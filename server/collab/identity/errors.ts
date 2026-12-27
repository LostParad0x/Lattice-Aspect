import type { IdentityErrorCode } from '../../../shared/collab/identity-api.js';

/**
 * The identity service's refusals (package 1D), in a module of their own so the file helpers (record.ts) can raise the
 * same retryable refusal as the service without importing it. Each has its own code and HTTP status, answered as it is by
 * the routes; its message is a sentence for the page and never quotes a secret.
 */
export type IdentityRefusal = IdentityErrorCode | 'CONFIRM_REQUIRED' | 'READ_ONLY' | 'BAD_REQUEST';
export type IdentityStatusCode = 400 | 403 | 404 | 409 | 501 | 503;

const STATUS: Record<IdentityRefusal, IdentityStatusCode> = {
  ALREADY_SET_UP: 409, NOT_SET_UP: 409, KEYS_UNREADABLE: 409, NO_PERSON_KEY: 409, NOT_A_DEVICE: 409,
  WRONG_PASSPHRASE: 400, BACKUP_DAMAGED: 400, NOT_A_BACKUP: 400, BACKUP_TOO_NEW: 400, BACKUP_INCONSISTENT: 400,
  BAD_CODE: 400, OWN_DEVICE: 409, WRONG_PERSON: 409, WRONG_DEVICE: 409, STALE_DELEGATION: 409, DELEGATION_REVOKED: 409, DELEGATION_INVALID: 400,
  UNKNOWN_DEVICE: 404, ALREADY_REVOKED: 409, TOO_MANY_DEVICES: 409, NOT_RECOVERABLE: 409, KEY_FILE_EXISTS: 409, NOT_AVAILABLE: 501,
  ALREADY_ABOVE: 409, BLOCKED: 409, BUSY: 503, CONFIRM_REQUIRED: 409, READ_ONLY: 403, BAD_REQUEST: 400,
  CONFIRM_STALE: 409, CHANGED_ELSEWHERE: 409,
};

export class IdentityError extends Error {
  readonly status: IdentityStatusCode;
  constructor(message: string, readonly code: IdentityRefusal) {
    super(message);
    this.status = STATUS[code];
  }
}

/** A passing failure (a file Windows held open, a decrypt Windows did not answer): nothing is decided from it. */
export const busy = (what: string): IdentityError => new IdentityError(`${what} Nothing was changed; try again in a moment.`, 'BUSY');

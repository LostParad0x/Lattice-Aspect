import { DURABILITY_LABEL, type DurabilityState } from '@shared/collab/protocol';
import { nextStep } from '../words';

/**
 * Words the P3 tabs share: what to do after a refusal (the service's own sentence is always shown first), and how a
 * change stands once it was sent. A change the host has not accepted yet is said as pending, never as done.
 */

/** What to do next after a refusal from the agents, share or lifecycle routes; 3A's table first. */
export function refusalNext(code: string | undefined): string | null {
  const base = nextStep(code);
  if (base) return base;
  switch (code) {
    case 'NOT_ALLOWED': return 'Your role or the owner’s grant does not allow this. The owner can change it.';
    case 'NOT_FOUND': return 'It is not there, or it is not shown to you. Read the list again.';
    case 'LIMIT': return 'A limit was reached. Try again once some work finishes.';
    case 'CONFLICT': case 'NO_CHANGE': return 'It already changed. Read it again before trying.';
    case 'NOT_OPEN': return 'The project is not open on this PC. Open it in Shared projects first.';
    case 'NOT_JOINED': return 'This PC has not received the project yet. Wait for it to finish synchronising.';
    case 'ACCESS_REMOVED': return 'Your access to this project was removed.';
    case 'UNREACHABLE': return 'The PC that runs it cannot be reached now. Try again when it is back.';
    case 'WRONG_ROLE': return 'Only the PC that hosts the project can do this. A member exports instead.';
    case 'MOVE_HOSTING': return 'Moving hosting to another device is not available here yet.';
    case 'LAST_OWNER': return 'Hand ownership to someone first, or leave with the project archived or deleted.';
    case 'PROJECT_CLOSED': return 'The project is archived or deleted. Restore it first.';
    case 'HAS_MEMBERS': return 'Others still hold this project through this PC. Stop hosting first, or keep the copy.';
    case 'BACKUP_DAMAGED': case 'NOT_A_BACKUP': case 'INCONSISTENT': return 'This file is not a whole, unchanged backup of this project.';
    case 'TOO_NEW': return 'A newer Lattice Aspect made this file. Update first.';
    case 'EXISTS': return 'This PC already holds that project. Restore into a PC that does not.';
    case 'BAD_PATH': case 'BAD_HASH': case 'BAD_LINEAGE': case 'NOT_AN_EXPORT': return 'The file did not pass its checks, so nothing was imported.';
    case 'TOO_LARGE': return 'The file is larger than Lattice Aspect takes.';
    case 'REJECTED': return 'The host did not accept it. Read the project again.';
    default: return null;
  }
}

/** How a change stands after it was sent: accepted, or still on its way (never shown as done before the host says so). */
export function durabilityWords(d: DurabilityState | string | undefined): { label: string; pending: boolean } {
  if (!d) return { label: 'Sent', pending: true };
  const label = (DURABILITY_LABEL as Record<string, string>)[d] ?? d;
  return { label, pending: d !== 'accepted' };
}

/** A time in plain words: "3 minutes ago", "in 2 hours". */
export function agoWords(at: number | null | undefined, now = Date.now()): string {
  if (!at) return 'not known';
  const diff = at - now, m = Math.round(Math.abs(diff) / 60_000);
  const span = m < 1 ? 'less than a minute' : m < 60 ? `${m} minute${m === 1 ? '' : 's'}` : m < 48 * 60 ? `${Math.round(m / 60)} hour${Math.round(m / 60) === 1 ? '' : 's'}` : `${Math.round(m / 1440)} days`;
  return diff >= 0 ? `in ${span}` : `${span} ago`;
}

/** A count with its noun. */
export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** Bytes in plain words. */
export function bytesWords(n: number): string {
  if (n < 1024) return `${n} bytes`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

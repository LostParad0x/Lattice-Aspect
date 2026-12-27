/**
 * Who reads and writes the vault (upgrade plan 2.0 and 2.1, 2026-11-10). Every read and write function of the vault
 * service takes a `who` first: an opaque principal that this package never judges, only passes along and, on a write,
 * records with the version it keeps. The trust model (a separate package) decides who may read and write what; it
 * attaches at `VaultAccessCheck`, which nothing here sets, so attaching it changes no call site.
 */

/** An opaque principal: the vault code records it and hands it to the access check, and reads nothing else from it. */
export type VaultWho = Readonly<Record<string, unknown>>;

/** The principals the app itself uses until the trust model names its own. */
export const VAULT_WHO = {
  /** The owner, from his own page (an editor save that passed the approval check). */
  ownerPage: (via: string): VaultWho => ({ kind: 'owner', via }),
  /** The owner at the command line (scripts/vault-history.mjs). */
  ownerCli: (): VaultWho => ({ kind: 'owner', via: 'cli' }),
  /** One of the app's own services (project discovery, the projects service behind Home, the vault map). */
  app: (id: string): VaultWho => ({ kind: 'app', id }),
  /** Whoever called a route (the page, the remote door): the trust model will say who that is; until then, the route and door. */
  request: (route: string, door: boolean): VaultWho => ({ kind: 'request', route, door }),
} as const;

export type VaultOp = 'read' | 'list' | 'search' | 'write' | 'restore' | 'history' | 'recover';

/**
 * The trust model's attachment point: called before every read and write with who, the operation and the vault-relative
 * target ('' for the whole vault). It may throw to refuse. This package never sets one.
 */
export type VaultAccessCheck = (who: VaultWho, op: VaultOp, target: string) => void;

/** What can be written as a note: notes and plain text, as the editor has always allowed in the vault. */
export const NOTE_EXTS = ['.md', '.markdown', '.txt'];

/** A JSON-safe, bounded copy of a principal for the history record: plain values only, at most 16 fields of 200 characters. */
export function recordWho(who: VaultWho): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(who ?? {}).slice(0, 16)) {
    if (v === null || typeof v === 'number' || typeof v === 'boolean') out[k.slice(0, 60)] = v;
    else if (typeof v === 'string') out[k.slice(0, 60)] = v.slice(0, 200);
  }
  return out;
}
